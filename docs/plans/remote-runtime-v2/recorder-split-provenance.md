# 记录器代码拆分：出处清单

W23 S4（设计 §8）。App 侧的通用代码复制进 `src/shared/`，记录器保留自己的副本，两边从此各自演进。
本文件登记「哪份代码从哪来」，以及两边都要盯的共享修复。

- 复制来源：`claude/scry-performance-optimization-46ngcf` 的 `5a3cecf1`（合入 main `af3569cd` 之后）。
- 复制方式：只改相对 import 路径（`../../shared/*.js` → `../*.js`），其余逐字复制。
- 哈希是 `sha256` 的前 16 位十六进制，用于判断一边是否已经改过。

## 1. 逐文件对照

| 原路径（记录器，不动） | 新路径（App） | 复制时原文件哈希 | 复制后文件哈希 |
| --- | --- | --- | --- |
| `src/core/turn-recorder/aggregate-call-evidence.ts` | `src/shared/turn-capture/aggregate-call-evidence.ts` | c417bbf1ab1cb0f0 | c5fb62134a28ff3d |
| `src/core/turn-recorder/aggregate-capture.ts` | `src/shared/turn-capture/aggregate-capture.ts` | 562d52d6e63e62f6 | 37f43751f72c457d |
| `src/core/turn-recorder/aggregate-hooks.ts` | `src/shared/turn-capture/aggregate-hooks.ts` | 5f2b58bb61cdfebe | 134aa4eb56a9f426 |
| `src/core/turn-recorder/aggregate-usage.ts` | `src/shared/turn-capture/aggregate-usage.ts` | 9b8081a3c4d574dd | dbc240cc792438bd |
| `src/core/turn-recorder/aggregate.ts` | `src/shared/turn-capture/aggregate.ts` | 21d0302422961056 | 5067d7fb2d6f94fd |
| `src/core/turn-recorder/app-trace-content.ts` | `src/shared/turn-capture/app-trace-content.ts` | 9bf0b10e85bd89e9 | 9bf0b10e85bd89e9 |
| `src/core/turn-recorder/change-journal.ts` | `src/shared/turn-capture/change-journal.ts` | 1009a38ec59cb2c2 | 5a73de9219c517e7 |
| `src/core/turn-recorder/config.ts` | 已删除（W23-C） | e4cf011fb53f2c38 | e4cf011fb53f2c38 |
| `src/core/turn-recorder/content-policy.ts` | 已删除（W23-C） | 766e1369457e6c43 | 33e462594d6809b4 |
| `src/core/turn-recorder/content-store.ts` | `src/shared/turn-capture/content-store.ts` | 799632d2da67c63c | 4141a51b441a774f |
| `src/core/turn-recorder/git-branch-base.ts` | `src/shared/turn-capture/git-branch-base.ts` | 577ba7a78c1179c7 | 243a9a81b638c072 |
| `src/core/turn-recorder/git-capture-storage.ts` | `src/shared/turn-capture/git-capture-storage.ts` | 6532647dbabfb1d6 | 795239cdaac2d186 |
| `src/core/turn-recorder/git-capture.ts` | `src/shared/turn-capture/git-capture.ts` | 173ee65c5b8bf090 | 90c5fc5cbab9c556 |
| `src/core/turn-recorder/git-command.ts` | `src/shared/turn-capture/git-command.ts` | de57633ffba4f188 | 4e1dc870be11d81a |
| `src/core/turn-recorder/git-compute.ts` | `src/shared/turn-capture/git-compute.ts` | f7c3dd279164e98d | 146b0af5e9cc6484 |
| `src/core/turn-recorder/git-diff-history.ts` | `src/shared/turn-capture/git-diff-history.ts` | 2d95c7a0a8edcc6e | ad67514f067897f2 |
| `src/core/turn-recorder/git-lifecycle.ts` | `src/shared/turn-capture/git-lifecycle.ts` | 86bbf3f1c0e2c030 | 2753634e9aee5d4a |
| `src/core/turn-recorder/git-patches.ts` | `src/shared/turn-capture/git-patches.ts` | 154496caa9584e52 | 7c5e884b8c089f28 |
| `src/core/turn-recorder/git-repository-location.ts` | `src/shared/turn-capture/git-repository-location.ts` | ed58a39103ffec37 | 6327968df653f87d |
| `src/core/turn-recorder/git-targeted-snapshot.ts` | `src/shared/turn-capture/git-targeted-snapshot.ts` | cecd647bb5be3e48 | cecd647bb5be3e48 |
| `src/core/turn-recorder/git-turn-diff-policy.ts` | `src/shared/turn-capture/git-turn-diff-policy.ts` | 6b7d7aa21d468c5c | f6f2159989f2c935 |
| `src/core/turn-recorder/git-workspace-limits.ts` | `src/shared/turn-capture/git-workspace-limits.ts` | d146e4ee5339dfab | d146e4ee5339dfab |
| `src/core/turn-recorder/git-workspace-snapshot.ts` | `src/shared/turn-capture/git-workspace-snapshot.ts` | f486156acc482cc2 | f8c5f61a9393e441 |
| `src/core/turn-recorder/git-workspace.ts` | `src/shared/turn-capture/git-workspace.ts` | f8e4b57ec7e8ca37 | 41c56d9da33d29c5 |
| `src/core/turn-recorder/git.ts` | `src/shared/turn-capture/git.ts` | 8f81af0f7417670b | b072c4c73719fd90 |
| `src/core/turn-recorder/io.ts` | `src/shared/turn-capture/io.ts` | 667f5232c8f06884 | 667f5232c8f06884 |
| `src/core/turn-recorder/repository-mounts.ts` | 已删除（W23-C） | 90744d16079a6ad3 | 90744d16079a6ad3 |
| `src/core/turn-recorder/store-index.ts` | `src/shared/turn-capture/store-index.ts` | b2490878b40313fc | c56e7edd149ec357 |
| `src/core/turn-recorder/tool-content.ts` | `src/shared/turn-capture/tool-content.ts` | 4f6c6b0303cedfde | e8fd5ad4518e4e48 |

## 2. 不是逐字复制的四处

| 新路径 | 处理 | 理由 |
| --- | --- | --- |
| `src/shared/turn-capture/records.ts`（W23-C 已删除） | 从 `store.ts` 摘出只读的 `listRecords`（5 行） | App 只读记录；`store.ts` 的其余部分（写入、序列水位、归档、提交回调账本）不属于 App |
| `src/shared/turn-capture/aggregate.ts` + `aggregate-file-evidence.ts` + `aggregate-repository-locations.ts` | `aggregate.ts` 拆成三个文件：`modelSegmentsFrom`、`patchOmissionCode` 等文件证据辅助进 `aggregate-file-evidence.ts`，`withTurnDiffRepositoryLocations` 进 `aggregate-repository-locations.ts` | 单文件上限 20,000 字节；只做函数搬迁，导出面不变；拆分时 `aggregate-parity.test.ts` 对拍过新旧聚合输出（W23-C 删除了这个对拍测试，因为两份代码从此不再要求一致） |
| `src/shared/turn-capture/git.ts` | 去掉了 `git-worktree-baseline.ts` 的三项导出 | App 不用新建 worktree 的基线；`git-worktree-baseline.ts` 只有记录器自己的测试在用，因此没有复制 |
| `src/shared/mcpguard/*` | `src/cli/mcpguard-core.ts`（72,446 字节）按职责拆成 10 个文件 | 单文件上限是 20,000 字节，移动一个 72KB 文件就是新增一个超限文件；拆分只做声明搬迁，导出面由 `mcpguard/index.ts` 保持原样 |

`src/cli/mcpguard-core.ts` 拆分后的文件（都在 20,000 字节以内）：

| 新路径 | 字节 | 内容 |
| --- | --- | --- |
| `src/shared/mcpguard/types.ts` | 3,450 | 公开类型 |
| `src/shared/mcpguard/text.ts` | 10,582 | 稳定哈希、可移植路径、JSON Pointer、TOML 解析 |
| `src/shared/mcpguard/redact.ts` | 7,179 | 秘密脱敏与规范化 |
| `src/shared/mcpguard/launch.ts` | 9,178 | 启动命令行、根目录与 env 秘密来源、工具清单 |
| `src/shared/mcpguard/heuristics.ts` | 4,988 | 宽泛根目录、解释器与包管理启发式 |
| `src/shared/mcpguard/discovery.ts` | 10,330 | 配置发现、基线读取 |
| `src/shared/mcpguard/normalize.ts` | 6,627 | 目标归一化 |
| `src/shared/mcpguard/scan.ts` | 17,910 | 扫描规则与 SARIF |
| `src/shared/mcpguard/cli.ts` | 5,970 | `runCli`、参数解析、帮助 |
| `src/shared/mcpguard/index.ts` | 389 | 导出面（与原 `mcpguard-core.ts` 相同） |

## 3. 两边都要关注的共享修复

这三项在复制之前刚落到记录器里，App 和记录器各有一份，改一边要判断另一边是否也要改。

| 修复 | 提交 | 落在哪份文件 |
| --- | --- | --- |
| 转录和锚点扫描的读取上限（有界读取、同一失败不重试） | `1fa77c72`、`d5c23c32` | 记录器侧：`recorder-transcript-*`、`recorder-hook-*`；App 侧没有对应文件，只共享 `tool-content.ts` 的截断规则 |
| 符号链接挂载仓库的发现 | `43cae7eb`、`a9dff5f1` | `git-capture.ts`、`repository-mounts.ts`、`git-targeted-snapshot.ts` |
| 基线晚于写入时不报 0 改动 | `43cae7eb`、`a9dff5f1` | `git-capture.ts`、`git-compute.ts`、`git-turn-diff-policy.ts` |

另外，`git-workspace-limits.ts` 里的上限值是两份代码共同的行为边界：改一份就要同步另一份，否则 App 的 diff 和记录器的 diff 会在同一仓库上给出不同结论。

## 3.1 复制时去掉的注释

`src/shared/` 有「不新增说明性注释」的仓库规则（`npm run check:source-comments`），所以 App 侧的副本删掉了 9 个文件里的 30 条说明性注释（`git-repository-location.ts`、`repository-mounts.ts`、`git-capture.ts`、`git-compute.ts`、`config.ts`、`records.ts`、`aggregate-repository-locations.ts`、`turn-timing.ts`、`aggregate-parity.test.ts`）。代码与导出面不变；第 1 节的哈希是复制当时的原样内容，比较两份实现时忽略注释差异。

## 3.2 W23-C：App 不再认识 scry CLI

W23-C 起，scry CLI 对 App 只是一个外部工具：App 不读它的配置、不读它的数据目录、不在环境变量里为它做任何事。App 侧的副本因此改名并删减，两份代码不再要求保持一致；第 3 节的「共享修复」从此只作参考。

| 改动 | 说明 |
| --- | --- |
| 目录改名 `src/shared/recorder/` → `src/shared/turn-capture/` | 避免和 `src/shared/trace.ts` 及 CLI 的「recorder」混淆；内容是 App 自己的回合采集（聚合、git diff、正文存档、工具正文） |
| 删除 `config.ts`、`records.ts`、`content-policy.ts`、`repository-mounts.ts` | 前三个只用来读工作区的 `scry.config.json` 和 `.scry/` 记录；`repository-mounts.ts` 只被 `config.ts` 引用 |
| `tool-content.ts` 的 `ToolContentPolicy` 改成独立类型 | 原来从 `RecorderConfig['capture']` 派生 |
| `git-capture.ts`、`git-targeted-snapshot.ts`、`git-compute.ts` 去掉 `.scry` 数据目录排除 | 工作区里的 `.scry/` 与其他文件同等对待；是否忽略由工作区自己的 `.gitignore`/`info/exclude` 决定（`scry init` 会写 `info/exclude`） |
| `aggregate-hooks.ts`、`aggregate.ts` 去掉 `isRecorderHook` | 记录器自己的 hook 在 App 的证据里和其他 hook 一样计数、展示 |

以上文件的哈希已经和第 1 节不同，比较两份实现时以本节为准。

## 4. 之后的登记规则

任何一边改了第 1 节列的文件，都要在这里加一行：
改了哪个文件、提交 SHA、另一边是否需要同步（是／否／待定，附理由）。

第 2 节的文件是 App 独有的派生文件，只登记 App 侧的改动。