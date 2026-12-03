# P11 · 记录器独立成仓库（W24）

状态：设计草案（2026-12-03），§8 的决定待维护者确认。

前置：P10（#262）和 W23-C（#264）已经让 App 完全不依赖记录器。本设计处理反方向：记录器仍然依赖 App 的代码。

## 1. 目标与非目标

**目标**：`scry` CLI（包名 `scry-turn-recorder`）只依赖自己的代码和 Node 内置模块，可以整体搬到一个独立仓库，发布出来的包行为不变。

**非目标**：
- 不改记录格式、命令行为、hook 协议或上传方式。
- 不改 App。App 侧的 `src/main`、`src/shared` 一个字节都不动。
- 不抽 App 和 CLI 共用的包。两者不再有共同依赖，这是 W23-C「CLI 是外部工具」原则在另一个方向上的延续。

## 2. 现状（main `84eeee8d`）

从 `src/cli/scry.ts` 追全部静态和动态 import（测试除外）：

| 位置 | 文件数 | 说明 |
| --- | --- | --- |
| `src/core/turn-recorder/` | 115 | 记录器自己的代码 |
| `src/cli/` | 17 | 记录器自己的代码 |
| `src/shared/` | 34 | App 也在用 |
| `src/main/` | 6 | App 也在用：`normalize.ts`、`normalize-core.ts`、`normalize-hooks.ts`、`normalize-intervention.ts`、`normalize-transcript-identity.ts`、`danger.ts` |
| 合计 | 172 | 不依赖其他任何 App 文件；npm 运行时依赖为 0 |

记录器**直接** import 的 App 文件有 18 个，其余 22 个是被间接拉进来的：

- **直接**：`provider`、`trace`、`turn-record`、`turn-record-contracts`、`tool-content`、`credit-usage`、`file-evidence`、`logical-calls`、`model-timing`、`qoder-credit-requests`、`result-timing`、`runtime`（只有 `turns-summary.ts` 用，且只用 `AgentIntervention` 类型）、`turn-diff`、`turn-evidence-validation`、`turn-repository-location`、`usage-dedupe`，以及 `main/normalize.ts`、`main/danger.ts`。
- **间接**：
  - `runtime-input`、`runtime-provider`、`runtime-termination`、`runtime-types`、`workspace-selection`、`workspace-selection-input`、`model-price`、`source-control`：经 `runtime.ts`、`provider.ts` 拉进来；
  - `llm-performance`、`session-attention`、`secret-mask`、`background-work`、`billing`、`trace-usage`、`usage-identity`、`provider-compatibility`：经 `trace.ts`、`provider.ts` 拉进来；
  - `turn-record-validate`、`turn-intervention-validation`：经 `turn-record.ts` 拉进来；
  - `normalize-core`、`normalize-hooks`、`normalize-intervention`、`normalize-transcript-identity`：经 `normalize.ts` 拉进来。

测试和脚本：
- 记录器的测试里只有 1 条边指向 App：`turns-summary.test.ts` 引用 `src/renderer/format.ts`。
- `npm run check:cli-runtime` 还会跑 6 个 App 侧测试：`src/shared` 下 4 个、`src/main/normalize.test.ts`、`danger.test.ts`。它还跑 `claude-locate.test.ts`，但这个文件不在记录器依赖里，是历史遗留。
- CLI 侧脚本（`recorder-*`、`cli-*`、`b4v*`、`git-turn-diff-*`、`workspace-numstat-bench`、`publish-cli-internal*`）随 CLI 一起搬走。

## 3. 为什么复制，以及复制的真实成本

**复制不会造成记录格式分叉。** App 不写 turn record，也不上传任何记录：`src/main`、`src/daemon`、`src/renderer`、`src/preload` 里没有任何地方生成或校验 `TurnRecord`。往服务端送记录的只有 CLI。所以复制之后，记录格式只由 CLI 那一份决定，不会出现「服务端收到两种记录」。App 只用 `turn-record.ts` 里的类型展示自己存档的证据，这些数据不出 App。

**真实成本是 Provider 解析要维护两份。** 主要是 `normalize*.ts` 和 `danger.ts`：Provider 的会话记录或事件格式一变，App 和 CLI 要分别修。这是工作量，不会导致两边结果不一致：各自只对自己的产出负责。出处清单（§4 S3）会登记来源和哈希，修一边时可以查另一边要不要跟进，但不强制同步。

**不选共享包**：共享包会让 App 和 CLI 重新绑在一个发布节奏上，等于撤回 W23-C 的决定。

## 4. 方案（都在当前仓库完成，最后才搬仓库）

### S1 反向边界脚本

新增 `scripts/recorder-import-boundary.mjs`，规则与 `app-import-boundary.mjs` 对称：

- 扫描范围：`src/cli/`、`src/core/turn-recorder/` 下所有文件，**测试、夹具、bench 都包括在内**，以及 CLI 侧脚本。
- 允许的 import：上述两个目录内的相对路径、`node:` 内置模块、`vitest`（只允许测试和夹具用）。
- 其他一律算违规：任何指向 `src/main`、`src/shared`、`src/renderer`、`src/daemon`、`src/preload`、`src/host-runtime`、`src/test-support` 的相对 import，以及任何 npm 包。
- 解析方式沿用 App 脚本：静态 import/export、副作用 import、动态 `import()`、`require`、`.js` 回写 `.ts`。
- 白名单起始就是现状（40 个文件，再加 1 条测试边），只能缩，过期条目算失败。`--strict` 时白名单必须为空。
- 加进 CI，配一个测试，覆盖与 App 脚本相同的负向用例。

### S2 剪掉误拉进来的依赖

剪枝只发生在 CLI 自己的副本里（S3），App 的原文件不动。目标是让复制过去的文件尽量少：

| 候选 | 拉进来的原因 | 处理 |
| --- | --- | --- |
| `runtime.ts` 族（8 个间接文件） | `turns-summary.ts` 只要 `AgentIntervention` 类型；`provider.ts` 要 `runtimeProviderForProviderId`；`normalize.ts` 要 `classifyRunTermination` | 副本只保留这三样和它们实际依赖的代码 |
| `llm-performance`、`session-attention` | 经 `trace.ts` | 记录器不用性能统计，副本删掉相应导出 |
| `background-work`、`billing`、`trace-usage`、`usage-identity`、`provider-compatibility`、`secret-mask` | `trace.ts`、`provider.ts` 的类型引用 | 逐个核对记录器是否读这些字段；不读就在副本里收窄类型 |
| `turns-summary.test.ts` → `src/renderer/format.ts` | 测试里借 App 的格式化函数做断言 | 改成写死的期望值 |

剪完的数字在实现时报告。如果某个候选剪掉后改变了 CLI 输出（CLI 测试或 `smoke:cli-package` 有变化），就保留，不硬剪。

### S3 复制

- 目标目录：`src/core/turn-recorder/common/`（名字见 §8）。剩下的 `src/shared/*` 和 `src/main/*` 文件平铺进去，文件名不变。
- 只做两件事：改相对 import 路径，以及 S2 里的剪枝。其余逐字复制。
- 对应的测试一起复制：`turn-record.test.ts`、`credit-usage.test.ts`、`trace.test.ts`、`runtime.test.ts`、`normalize.test.ts`、`danger.test.ts`。
- `check:cli-runtime` 改为只跑 `src/cli`、`src/core/turn-recorder`，并去掉 `claude-locate.test.ts`。
- 出处清单：新建 `docs/plans/remote-runtime-v2/recorder-standalone-provenance.md`，格式同 `recorder-split-provenance.md`：原路径、新路径、复制前后哈希、哪些文件做了剪枝。
- `tsconfig.recorder.json` 不用改：入口仍是 `src/cli/scry.ts`，`rootDir` 仍是 `src`。

### S4 CLI 侧脚本

逐个检查 §2 列出的 CLI 脚本的 import。指向 App 代码的，改成指向 CLI 自己的副本。把这些脚本也纳入 S1 的扫描范围。

### S5 搬仓库（单独一步，S1–S4 合入并稳定后再做）

1. 新仓库只包含 `src/cli`、`src/core/turn-recorder`、CLI 脚本、`packages/turn-recorder-cli`、`tsconfig.recorder.json`/`tsconfig.cli.json` 的必要部分、CLI 的 CI（`cli-compat` 20/22/24 和发布检查）。
2. 在新仓库构建出与 scry 仓库**同一版本**的包，对比两边 `npm pack` 的产物（文件列表和内容哈希）一致，再切换发布源。
3. 切换之后，scry 仓库删除 CLI 代码、CLI 脚本和 CLI 的 CI 作业；README 指向新仓库。
4. CodeLens 取包的方式（npm 版本号）不变。

## 5. PR 拆分

| PR | 内容 | 对 CLI 产物的影响 |
| --- | --- | --- |
| A | S1：边界脚本、白名单（现状 40+1）、测试、CI 步骤 | 无 |
| B | S2+S3+S4：剪枝、复制、出处清单、`check:cli-runtime` 收窄、白名单清零并切到 `--strict` | 代码搬家；行为必须不变（§6） |
| C | S5：新仓库首发同版本包，scry 仓库删除 CLI | 发布源变化，包内容不变 |

## 6. 验收

- `node scripts/recorder-import-boundary.mjs --strict`：`violations=0, allowlisted=0`。
- `node scripts/app-import-boundary.mjs --strict` 仍为 0；`main-import-boundary` 可达数仍为 192；App 侧文件零改动（`git diff --stat -- src/main src/shared src/renderer src/daemon src/preload` 为空）。
- CLI 测试数不减少：复制过去的测试 + 原有测试 ≥ 改动前 `check:cli-runtime` 的测试数（1537）。数字不同时逐项说明。
- `npm run build:cli` 和 `npm run smoke:cli-package` 通过，输出字段与改动前相同（`init` 幂等、hook 已记录、doctor 健康等）。
- 行为对照：用同一组夹具（`src/cli/scry.test-fixture.ts`、Pi 集成夹具、记录器状态机夹具），在改动前后各跑一遍记录器，产出的记录逐字节相同（时间戳和 ID 字段先归一化）。
- S5 另加：新旧仓库 `npm pack` 产物一致。

## 7. 风险

- **剪枝改变行为**：靠 §6 的行为对照兜底。对照有任何差异，就撤回对应的剪枝。
- **两边的 Provider 解析逐渐不一样**：这是预期结果，不算缺陷。出处清单保留哈希，方便以后需要时对照。
- **白名单期间有人往 CLI 里加新的 App 依赖**：S1 先合入，只能缩的白名单会挡住。

## 8. 维护者决定

1. 副本目录名：`src/core/turn-recorder/common/`，还是别的名字？
2. 新仓库：名字是什么；是否用 `git filter-repo` 保留 `src/cli`、`src/core/turn-recorder` 的历史（建议保留）。
3. 搬走以后，App 修 Provider 解析时要不要提醒 CLI 一侧？建议不要求，只在出处清单里登记。
4. PR A 是否可以先单独合入（建议可以，它不改任何产物）。
