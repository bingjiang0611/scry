# 记录器独立：副本出处清单

设计见 [P11-recorder-standalone.md](./P11-recorder-standalone.md) 的 S3。本文记录 `src/core/turn-recorder/common/` 和 `src/core/turn-recorder/test-support/` 里每个文件的来源，供以后对照 App 侧的原件。

- 来源提交：main `84eeee8d`。下表的「原件 blob」是原件在该提交的 git blob 短哈希，`git cat-file -p <blob>` 可以取回当时的内容。
- 原件留在原处，App 继续使用；副本只给记录器用。两边此后各自演进，不要求保持一致。
- 副本允许的改动：相对 import 路径；去掉注释（`check:source-comments` 不允许记录器目录新增说明性注释）；`normalize.ts` 拆成两个文件。测试另外允许按职责拆文件（单文件 20,000 字节上限）。

## 1. 源文件（40 个原件，41 个副本）

副本目录 `src/core/turn-recorder/common/`，文件名不变。40 个里有 26 个与原件逐字节相同。

| 原件 | 副本 | 原件 blob | 改动 |
| --- | --- | --- | --- |
| `src/main/danger.ts` | `danger.ts` | `71db0e37d1` | 路径、注释 |
| `src/main/normalize-core.ts` | `normalize-core.ts` | `948386e177` | 路径、注释 |
| `src/main/normalize-hooks.ts` | `normalize-hooks.ts` | `14d85b2011` | 路径、注释 |
| `src/main/normalize-intervention.ts` | `normalize-intervention.ts` | `a830d19e3f` | 路径、注释 |
| `src/main/normalize-transcript-identity.ts` | `normalize-transcript-identity.ts` | `565808e5e8` | 注释 |
| `src/main/normalize.ts` | `normalize.ts` | `1a69bb5ebe` | 路径、注释、拆分 |
| `src/shared/background-work.ts` | `background-work.ts` | `31ca992d21` | 无 |
| `src/shared/billing.ts` | `billing.ts` | `5c2b5c0cc1` | 无 |
| `src/shared/credit-usage.ts` | `credit-usage.ts` | `e972edfac5` | 无 |
| `src/shared/file-evidence.ts` | `file-evidence.ts` | `69c5f7d930` | 无 |
| `src/shared/llm-performance.ts` | `llm-performance.ts` | `074425a43c` | 注释 |
| `src/shared/logical-calls.ts` | `logical-calls.ts` | `31f96d4b74` | 无 |
| `src/shared/model-price.ts` | `model-price.ts` | `ad37246293` | 注释 |
| `src/shared/model-timing.ts` | `model-timing.ts` | `4ec50c1416` | 无 |
| `src/shared/provider-compatibility.ts` | `provider-compatibility.ts` | `465919d089` | 无 |
| `src/shared/provider.ts` | `provider.ts` | `16a2c99ed7` | 无 |
| `src/shared/qoder-credit-requests.ts` | `qoder-credit-requests.ts` | `8b9e30151b` | 无 |
| `src/shared/result-timing.ts` | `result-timing.ts` | `3a9f3af00c` | 无 |
| `src/shared/runtime-input.ts` | `runtime-input.ts` | `1c1352453d` | 无 |
| `src/shared/runtime-provider.ts` | `runtime-provider.ts` | `2a2e62e110` | 无 |
| `src/shared/runtime-termination.ts` | `runtime-termination.ts` | `70c76100f2` | 无 |
| `src/shared/runtime-types.ts` | `runtime-types.ts` | `4340538438` | 注释 |
| `src/shared/runtime.ts` | `runtime.ts` | `595e6a7e81` | 无 |
| `src/shared/secret-mask.ts` | `secret-mask.ts` | `72283b694a` | 无 |
| `src/shared/session-attention.ts` | `session-attention.ts` | `0e8a50b76d` | 无 |
| `src/shared/source-control.ts` | `source-control.ts` | `09dab5da8c` | 无 |
| `src/shared/tool-content.ts` | `tool-content.ts` | `cd73113150` | 无 |
| `src/shared/trace-usage.ts` | `trace-usage.ts` | `8bc7a8a6c5` | 注释 |
| `src/shared/trace.ts` | `trace.ts` | `7bcf5912f0` | 无 |
| `src/shared/turn-diff.ts` | `turn-diff.ts` | `1999c59e1d` | 无 |
| `src/shared/turn-evidence-validation.ts` | `turn-evidence-validation.ts` | `72c748af33` | 注释 |
| `src/shared/turn-intervention-validation.ts` | `turn-intervention-validation.ts` | `b54b4d15e8` | 无 |
| `src/shared/turn-record-contracts.ts` | `turn-record-contracts.ts` | `687c54a781` | 注释 |
| `src/shared/turn-record-validate.ts` | `turn-record-validate.ts` | `363b775219` | 无 |
| `src/shared/turn-record.ts` | `turn-record.ts` | `52f1da1da0` | 无 |
| `src/shared/turn-repository-location.ts` | `turn-repository-location.ts` | `c96c64668c` | 注释 |
| `src/shared/usage-dedupe.ts` | `usage-dedupe.ts` | `899d7b8924` | 无 |
| `src/shared/usage-identity.ts` | `usage-identity.ts` | `45519c1393` | 注释 |
| `src/shared/workspace-selection-input.ts` | `workspace-selection-input.ts` | `73bdb57206` | 无 |
| `src/shared/workspace-selection.ts` | `workspace-selection.ts` | `e65cfd23ee` | 无 |

`normalize.ts` 的拆分：原件 23,061 字节，去掉注释后约 20.3 KB，仍超过单文件上限。`normalizeSdkMessage`、`humanEvent`、`extractUserText` 和两个只被它们用到的内部函数移到 `normalize-sdk.ts`；`normalize.ts` 保留 transcript 解析，并原样再导出 `NormalizeCtx`、`extractUserText`、`humanEvent`、`normalizeSdkMessage`，导入方不需要改。

核对方法：原件和副本各自用 `tsc --removeComments` 编译，把 import 路径归一化后逐文件比对输出。结果：记录器包的 172 个原有产物文件中 171 个一致；只有 `normalize.js` 不同（拆分所致），另多出 `normalize-sdk.js`。

## 2. 测试

副本同样放在 `src/core/turn-recorder/common/`。「用例数」是 vitest 报告的数目。

| 原测试 | 副本 | 用例数（原 → 副本） | 改动 |
| --- | --- | --- | --- |
| `src/main/danger.test.ts` | `danger.test.ts` | 5 → 5 | 注释 |
| `src/main/normalize.test.ts` | `normalize.test.ts`、`normalize-tool-results.test.ts`、`normalize-transcript.test.ts` | 54 → 25 + 18 + 11 | 路径、注释、拆文件 |
| `src/main/normalize-intervention.test.ts` | `normalize-intervention.test.ts` | 8 → 8 | 路径、注释 |
| `src/main/normalize-qoder-wrapper.test.ts` | `normalize-qoder-wrapper.test.ts` | 8 → 8 | 无 |
| `src/main/normalize-skill-evidence.test.ts` | `normalize-skill-evidence.test.ts` | 5 → 5 | 路径、注释 |
| `src/shared/billing.test.ts` | `billing.test.ts` | 1 → 1 | 无 |
| `src/shared/credit-usage.test.ts` | `credit-usage.test.ts` | 4 → 4 | 路径 |
| `src/shared/llm-performance.test.ts` | `llm-performance.test.ts` | 9 → 8 | 注释、少 1 个用例 |
| `src/shared/provider-compatibility.test.ts` | `provider-compatibility.test.ts` | 11 → 11 | 无 |
| `src/shared/reason-codes-compat.test.ts` | `reason-codes-compat.test.ts` | 14 → 14 | 无 |
| `src/shared/result-timing.test.ts` | `result-timing.test.ts` | 4 → 4 | 无 |
| `src/shared/runtime.test.ts` | `runtime.test.ts`、`runtime-input.test.ts` | 27 → 18 + 9 | 拆文件 |
| `src/shared/source-control.test.ts` | `source-control.test.ts` | 2 → 2 | 无 |
| `src/shared/trace.test.ts` | `trace.test.ts` | 11 → 11 | 无 |
| `src/shared/turn-diff-normalize.test.ts` | `turn-diff-normalize.test.ts` | 7 → 7 | 无 |
| `src/shared/turn-record.test.ts` | `turn-record.test.ts` | 18 → 18 | 注释 |
| `src/shared/usage-dedupe.test.ts` | `usage-dedupe.test.ts` | 4 → 4 | 无 |
| `src/shared/usage-identity.test.ts` | `usage-identity.test.ts` | 6 → 6 | 无 |
| `src/shared/workspace-selection-input.test.ts` | `workspace-selection-input.test.ts` | 3 → 3 | 无 |

合计 19 个原测试 201 个用例，副本 22 个文件 200 个用例。

与原件不同的地方：

- **没有复制的用例（1 个）**：`llm-performance.test.ts` 的「excludes done runs at the production registry boundary」。它测的是 App 的 `src/main/run-registry.ts`，记录器没有这个模块。原用例留在 App 侧。
- **`turn-capture/aggregate` 换成记录器自己的 `aggregate`**：`normalize-intervention`、`normalize-skill-evidence`、`credit-usage` 三个测试原来从 App 的 `src/shared/turn-capture/aggregate` 导入 `aggregateTurnEvidence`，副本改为导入记录器的 `src/core/turn-recorder/aggregate`。用例和断言没有改，全部通过。
- **拆文件**：`normalize.test.ts`（44 KB）按被测对象拆成三个：SDK 消息的模型、工具调用、结果与用量（保留原名，另含 `humanEvent`、流式文本、审计标记、`maskSecrets`）；工具结果、子 Agent 状态、Skill 与 hook（`normalize-tool-results`）；transcript 解析（`normalize-transcript`）。`runtime.test.ts`（23 KB）拆成两个：启动、分叉、权限与身份（保留原名）；图片附件与提问（`runtime-input`）。用例原样搬动，只调整了文件头的 import。

没有专门测试文件的副本（如 `logical-calls.ts`、`file-evidence.ts`、`model-timing.ts`）在 App 侧也没有专门的测试，由记录器原有的测试间接覆盖，这一点复制前后没有变化。App 侧另有 167 个测试导入了这 40 个文件中的某一个，但它们测的是 App 自己的代码，没有复制。

## 3. 测试支持

目录 `src/core/turn-recorder/test-support/`，由 `vitest.recorder.config.ts` 引用。

| 原件 | 副本 | 改动 |
| --- | --- | --- |
| `src/test-support/isolated-home-root.ts` | `isolated-home-root.ts` | 无 |
| `src/test-support/user-home-isolation.ts` | `user-home-isolation.ts` | 无 |
| `src/test-support/real-home-guard.ts` | `real-home-guard.ts` | 注释 |
| `src/test-support/real-home-guard.test.ts` | `real-home-guard.test.ts`（5 → 5） | 注释 |
| `src/test-support/isolated-env.ts` | `isolated-env.ts` | 无 |

这几个文件保证测试只写临时 HOME：`isolated-home-root` 建临时根目录，`user-home-isolation` 把每个测试进程的 `HOME` 指过去，并在结束时检查真实的 `~/.scry` 没有被改动。

## 4. 记录器原有测试里改掉的 App 依赖

- `src/core/turn-recorder/turns-summary.test.ts` 的「与 App 概览数字一致」用例原来调用 `src/renderer/format.ts` 现算期望值。现在改成写死的数值，取自同一组事件在 main `84eeee8d` 上由渲染端函数算出的结果（调用 5 次，其中普通工具 2、MCP 1、Skill 1、子 Agent 1；hook 1 个处理实例、2 个生命周期事件；文件 2 行；分段 2 行）。文件行的断言从「包含」收紧为「完全相等」。
- `daemon.test.ts`、`daemon-transport.test.ts` 改为使用 `test-support/isolated-env.ts`。
- 三个脚本改为引用副本：`scripts/recorder-contention.measurement.test.ts`、`scripts/recorder-engine.measurement.test.ts`、`scripts/cli-summary-experiment.mjs`。
