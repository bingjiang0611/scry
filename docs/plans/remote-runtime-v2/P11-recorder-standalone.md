# P11 · 记录器独立成仓库（W24）

状态：第 3 版（2026-12-03）。维护者已确认 §10 的大部分决定；PR A 已实现。

前置：P10（#262）和 W23-C（#264）已经让 App 完全不依赖记录器。本设计处理反方向：记录器仍然依赖 App 的代码。

## 1. 目标与非目标

**目标**：`scry` CLI（包名 `scry-turn-recorder`，内部源 `@ali/scry-turn-recorder`）只依赖自己的代码和 Node 内置模块，可以整体搬到独立仓库。发布出来的包行为不变，消费方正在用的路径和导出不变（§3）。

**非目标**：
- 不改记录格式、命令行为、hook 协议或上传方式。
- 不改 App 的行为。`src/main`、`src/shared` 里被复制的文件原样保留；App 侧只有 S0 的 `mcpguard` 入口搬家和 F1 两处改动。
- 不抽 App 和 CLI 共用的包。
- 本工作不发布 npm 包、不移动 dist-tag；发版由维护者决定。

## 2. 现状（main `84eeee8d`）

从 `src/cli/scry.ts` 追全部静态和动态 import（测试除外），共 172 个文件，与 `packages/turn-recorder-cli/dist` 里的 172 个 `.js` 一致：

| 位置 | 文件数 | 说明 |
| --- | --- | --- |
| `src/core/turn-recorder/` | 115 | 记录器自己的代码 |
| `src/cli/` | 17 | 记录器自己的代码 |
| `src/shared/` | 34 | App 也在用 |
| `src/main/` | 6 | App 也在用：`normalize.ts`、`normalize-core.ts`、`normalize-hooks.ts`、`normalize-intervention.ts`、`normalize-transcript-identity.ts`、`danger.ts` |

记录器直接 import 的 App 文件 18 个，其余 22 个被间接拉进来（经 `runtime.ts`、`provider.ts`、`trace.ts`、`turn-record.ts`、`normalize.ts`）。npm 运行时依赖为 0。

第 1 版漏掉的事实：

- **`src/cli` 不全是记录器**。`src/cli/mcpguard.ts` 和 4 个 `mcpguard-scan-*.test.ts` 是 App 的 MCP 检查工具，依赖 `src/shared/mcpguard`，由 `tsconfig.cli.json` 编到 `out/cli`。它留在 scry 仓库。
- **4 个记录器文件从 CLI 入口够不到**，不在包里：`src/core/turn-recorder/` 下的 `content-policy.ts`、`git-branch-base.ts`、`git-diff-history.ts`、`git-workspace-snapshot.ts`。它们还额外拉着 `src/shared/workspace-diff.ts`、`diff-history.ts`。
- **测试的边不止 1 条**：`turns-summary.test.ts` → `src/renderer/format.ts`；`daemon.test.ts`、`daemon-transport.test.ts` → `src/test-support/isolated-env.ts`；`vitest.config.ts` 的 globalSetup/setupFiles 来自 `src/test-support`；有测试 import `esbuild`。
- **覆盖被复制文件的测试不止 6 个**。`check:cli-runtime` 点名了 6 个，App 侧还有至少 12 个测试文件在测这 40 个文件（`normalize-qoder-wrapper`、`normalize-intervention`、`normalize-skill-evidence`、`result-timing`、`turn-diff-normalize`、`usage-dedupe`、`usage-identity` 等），其中一部分同时 import App 独有的代码。`check:cli-runtime` 里的 `claude-locate.test.ts`（21 个用例）与记录器无关。
- **不能逐字复制**：40 个文件里 14 个带注释（约 100 处），而 `check:source-comments` 不允许 `src/core/turn-recorder` 新增说明性注释；`src/main/normalize.ts` 有 23,061 字节，去掉注释仍超过 20,000 字节的单文件上限，必须拆。

## 3. 包的消费方

已知两个：CodeLens（按版本号取包，整包打进自己的运行时）和 trade-telemetry。

下表先取自 trade-telemetry 的评审镜像仓库（2026-11-15 的快照，钉在 0.2.72），再由 trade-telemetry 一侧按当前主干（钉在 0.2.98）核对：三条包内路径没有变，没有新增；主干上没有任何地方引用 `dist/shared/*` 或 `dist/main/*`。

| 用法 | 位置 | 经过 Node 包解析吗 |
| --- | --- | --- |
| `require.resolve('<包>/package.json')`，再读 `version` | uploader、发布 CI | 是 |
| 按文件路径执行 `<包目录>/dist/cli/scry.js` | uploader、shell hook、Python hook、打进运行时目录后的自检 | 否 |
| `import(require.resolve('<包>/dist/core/turn-recorder/commit-environment.js'))`，调用 `recordUploadEnvironment(root, id, env)`，读返回值里的 `SCRY_TURN_UPLOAD_ENABLED` | uploader | 是 |
| 命令：`version`（输出必须等于 `package.json` 的版本号）、`init --workspace <dir> --json`、`status`（退出码 2 或 3 时仍然输出 JSON，CodeLens 依赖这一点）、`turns export`、`recorder stop --workspace`、`recorder hook --capture-mode session --queue-only --event …`、`recorder capture start\|stop --defer`；环境变量 `SCRY_CLI_PATH` | uploader、hook、CodeLens | — |
| 守护进程的本地接口 `/v1/status`、`/v1/stop`，收件箱文件的格式，`.scry` 数据目录的布局 | CodeLens | — |
| `dependencies` 里钉死精确版本 | `uploader/package.json` | — |

结论：

1. trade-telemetry 钉死版本，只有它自己升版本时才会看到变化。到目前为止的 #262、#264 和 PR A 都没有改包的产物。
2. 它用到的三条路径（`package.json`、`dist/cli/scry.js`、`dist/core/turn-recorder/commit-environment.js`）在 S3 里**不移动**。`commit-environment.ts` 只依赖同目录的 `io.ts` 和 `node:path`，不涉及被复制的文件。
3. S3 会移动的是 `dist/shared/*`、`dist/main/*`。镜像里没有任何地方引用这两个目录。
4. 唯一可能弄坏它的改动是给包加 `exports`：一旦加了，没列出来的深层路径（包括 `package.json`）都会解析失败。搬仓库并不需要 `exports`，所以它推迟到搬完以后单独做（S2）。
5. 命令行为、守护进程接口、收件箱格式和 `.scry` 布局都属于「不改」的范围（§1）。W24 只搬文件，这些由记录器现有的测试守着，验收要求这些测试一个不少（§8）。

## 4. 为什么复制

**复制不会造成记录格式分叉。** App 不写也不上传 turn record；生产代码里只把 `AgentTurnRecord['status']` 当类型用。往服务端送记录的只有 CLI，复制后记录格式只由 CLI 那一份决定。

**真实成本是 Provider 解析要维护两份**（`normalize*.ts`、`danger.ts`）。Provider 的格式一变，两边分别修。这是工作量，不会让两边结果互相矛盾：各自只对自己的产出负责。

**不选共享包**：共享包会把 App 和 CLI 重新绑到一个发布节奏上，等于撤回 W23-C 的决定。

## 5. 方案

先做能机械核对的复制，剪枝不在 W24 里做。

### S0 前置清理（不改包的产物）

- `mcpguard` 是 App 自己的 MCP 配置静态检查：库在 `src/shared/mcpguard/`，App 的 MCP 信任面板在用；`src/cli/mcpguard.ts` 只是它的命令行入口（`npm run mcpguard`）。入口搬到 `src/shared/mcpguard/bin.ts`，4 个测试改名为同目录下的 `scan-*.test.ts`，`tsconfig.cli.json` 和 `package.json` 跟着改。（PR A 已做。）
- 删除 §2 里够不到的 4 个记录器文件和 `content-policy.test.ts`。删除前后 `build:cli` 的产物逐文件一致。（PR A 已做。）
- W23-C 的 F1：`scripts/concurrent-performance.mjs` 拆成只测 App，删掉 `src/daemon/supervisor.ts` 透传 `SCRY_CLI_PATH` 的那段。它是性能测量脚本，要在 macOS 上验证，所以单独一个 PR，在 S5 之前完成。

### S1 反向边界脚本

新增 `scripts/recorder-import-boundary.mjs`，规则与 `app-import-boundary.mjs` 对称：

- 扫描 `src/cli/`、`src/core/turn-recorder/` 的全部文件（含测试、夹具、bench）和 CLI 侧脚本（S4 的名单）。
- 允许：这两个目录和 `packages/turn-recorder-cli/` 内的相对路径、CLI 侧脚本之间互相引用、Node 内置模块；测试和夹具另外允许 `vitest`、`esbuild`。
- 其余算违规：落在别处的相对 import，以及其他 npm 包。脚本里用字符串拼出来的 `dist/shared/`、`dist/main/` 路径也算（这两个目录在 S3 会换位置）。
- 白名单 `scripts/recorder-import-boundary-allowlist.json` 从现状开始，只能缩，过期条目算失败；`--strict` 时必须为空。
- 现状（PR A）：190 条，指向 21 个目标：记录器直接 import 的 18 个 App 文件、`src/test-support/isolated-env.ts`、`src/renderer/format.ts`、一条 `dist/shared/turn-record.js` 路径。其余 22 个 App 文件是被这 18 个间接拉进来的，S3 一起复制。
- 已加进 CI（`npm run check:recorder-boundary`），测试 `scripts/recorder-import-boundary.test.ts` 的负向用例与 App 脚本对称。

### S2 消费方契约

- **契约测试**先于任何搬动合入（PR A 已做）：`scripts/cli-package-consumer-contract.mjs`，由 `smoke:cli-package` 在装好的包上执行。它按 §3 的写法逐条跑：
  - 用包名解析 `package.json` 并读版本；
  - 用包名解析并导入 `commit-environment.js`，先对没有存档的记录调用 `recordUploadEnvironment`，再存一条 `SCRY_TURN_UPLOAD_ENABLED=0` 后读回；
  - 按文件路径执行 `dist/cli/scry.js version`，比对版本号；
  - `status` 在未初始化的工作区退出码 2、初始化后退出码 3，两次都输出 JSON；
  - `init --workspace --json`、`turns export` 输出 JSON；`recorder stop --workspace` 在没有守护进程时成功。
- 负向对照：给包临时加一个不含深层路径的 `exports`，契约测试按预期失败（`ERR_PACKAGE_PATH_NOT_EXPORTED`）。
- session capture 的命令（`recorder hook --capture-mode session`、`recorder capture start|stop --defer`）和守护进程接口需要完整的会话上下文，由 `src/cli`、`src/core/turn-recorder` 现有的单元测试覆盖，不在契约测试里重复。
- **`exports` 推迟**：搬完仓库后单独做（TODO 第 57 行的要求仍然有效）。到时候的条目至少包括 `./package.json`、`./dist/cli/scry.js`、`./dist/core/turn-recorder/commit-environment.js`，再加一个推荐的稳定名字 `./commit-environment`；契约测试同时断言兼容路径能解析、`dist` 下其他路径解析失败。上传器是通过 Node 的包解析去找 `package.json` 和 `commit-environment.js` 的，漏列任何一条都会弄坏它。

### S3 复制

- 目标目录 `src/core/turn-recorder/common/`（名字见 §10），40 个文件平铺，文件名不变。
- 允许的改动只有三种：相对 import 路径；去掉注释；`normalize.ts` 拆成两个文件，原文件名保留并导出同样的名字。
- 核对方法：原文件和副本各自用 `tsc`（`removeComments`）编译，把 import 路径归一化后逐文件比对输出。`normalize.ts` 例外，改为比对导出名单，并由它的全部测试和 §8 的行为对照兜底。
- 测试：把覆盖这 40 个文件的测试都复制过去（§2 的 6 + 至少 12 个）。同时测了 App 独有代码的测试，只复制与这 40 个文件有关的用例。`turns-summary.test.ts` 改成写死的期望值；`isolated-env` 复制一份到记录器的测试支持目录；记录器用自己的 vitest 配置。
- `check:cli-runtime` 改为只跑 `src/cli`、`src/core/turn-recorder`，去掉 `claude-locate.test.ts`。
- 包内布局：`dist/shared/*`、`dist/main/*` 变成 `dist/core/turn-recorder/common/*`；`dist/cli/*` 和 `dist/core/turn-recorder/` 下原有文件的路径不变。仓库里按 dist 路径引用这两个目录的脚本同步改。
- 出处清单 `docs/plans/remote-runtime-v2/recorder-standalone-provenance.md`：原路径、新路径、来源提交、三种改动里用了哪几种、每个测试文件复制前后的用例数。
- `tsconfig.recorder.json` 不用改。

### S4 CLI 侧脚本

`recorder-*`、`cli-*`、`git-turn-diff-*`、`workspace-numstat-bench`、`publish-cli-internal*`、`measure-recorder-cold-window.mjs`、`replay-qoder-stop-samples.mjs`：指向 App 代码或 `dist/shared`、`dist/main` 的引用改成指向副本。它们已在 S1 的扫描范围内。`b4v*` 是 App 守护进程的验收脚本，不属于 CLI，留在 scry 仓库（W23-C 报告 F3 把它列错了）。

### S5 搬仓库（S0–S4 合入并稳定后单独做）

1. 新仓库包含：`src/cli`、`src/core/turn-recorder`、CLI 脚本、`packages/turn-recorder-cli`、`tsconfig.recorder.json`、记录器的 vitest 配置和测试支持、`check-source-comments` 里与记录器有关的部分、反向边界脚本、CI（`cli-compat` 20/22/24、打包、契约测试、发布检查）。
2. 在新仓库构建记录器包，与 scry 仓库 `main`（`4474a0cd`）编译产物做 import 路径归一化比对，确认 171/172 一致（唯一差异为 `normalize.ts` 拆出 `normalize-sdk.ts`）后，将新仓库定为唯一发布源。新仓库不重发已发布的 `0.2.98`（包内布局已由 `dist/main`、`dist/shared` 变为 `dist/core/turn-recorder/common`），首次产品改动时升至 `0.2.99`；发版与 dist-tag 由维护者决定。
3. scry 仓库删除：CLI 代码和脚本；`package.json` 里的 `build:cli`、`check:cli-*`、`smoke:cli-package`；`ci.yml` 里 `node` 作业的记录器构建和打包、`cli-compat` 作业以及 `Check` 的 `needs`；`validation-changes.yml` 的记录器路径规则；`tsconfig.node.json` 和 `vitest.config.ts` 里的 `src/cli`；`check-source-comments` 和 `app-import-boundary` 里的记录器路径。README 指向新仓库。
4. CodeLens、trade-telemetry 取包的方式不变（包名、版本号不变）。

### 不在 W24 里做：剪枝

剪枝指的是：复制过去的 40 个文件里，有不少代码 CLI 根本不执行（例如 `runtime.ts` 一族 8 个文件，CLI 只用到其中一个类型；`llm-performance` 的性能统计 CLI 不用）。把这些从 CLI 的副本里删掉，CLI 仓库更小、更好维护，行为不变。它是可选的整理，不是搬仓库的前提。如果在复制的同时删，「副本与原件一致」就没法机械核对，所以移出 W24，搬完仓库后在新仓库里单独做，每次各自用行为对照验证。

## 6. PR 拆分

| PR | 内容 | 对包的影响 |
| --- | --- | --- |
| A | S0（`mcpguard` 入口搬家、删 4 个够不到的文件）+ S1 边界脚本（白名单为现状）+ S2 契约测试 | 无：产物 172 个文件与 main 逐个一致 |
| F1 | `concurrent-performance` 拆成只测 App | 无 |
| C | S3 + S4：复制、出处清单、`check:cli-runtime` 收窄、白名单清零并切到 `--strict` | `dist/shared`、`dist/main` 换目录；对外路径不变 |
| D | S5：新仓库首发同版本包，scry 仓库删除 CLI | 发布源变化，包内容不变 |
| B | `exports`，搬完仓库后在新仓库里做 | 只有 `package.json` 多一个字段 |

顺序：A → F1 → C → D → B。

## 7. 对 App 的影响

A 只动 `mcpguard` 入口的位置，F1 只动性能脚本和 `supervisor.ts` 的一处透传；C、D 不动 App 的运行代码。每个 PR 都要求 `app-import-boundary --strict` 为 0、`main-import-boundary` 可达数为 192。

## 8. 验收

- `node scripts/recorder-import-boundary.mjs --strict`：`violations=0, allowlisted=0`（PR C 起）。
- App 侧：两条边界脚本结果不变；PR C 的 `git diff --stat -- src/main src/shared src/renderer src/daemon src/preload` 为空。
- 测试：按文件对账，不用总数门限。出处清单里每个被复制的测试文件，复制后的用例数等于复制前；只复制了一部分的，逐条列出没复制的用例和理由。记录器原有测试一个不少。
- `npm run build:cli`、`npm run smoke:cli-package`（含 S2 契约测试）通过。
- 包对照：PR A 前后 `npm pack` 的文件列表和内容哈希一致；PR C 前后，除 `dist/shared`、`dist/main` 换目录和由此改变的 import 路径外，其余文件内容一致。
- 行为对照：同一组夹具（`src/cli/scry.test-fixture.ts`、Pi 集成夹具、记录器状态机夹具）在 PR C 前后各跑一遍，产出的记录在归一化时间戳和 ID 后逐字节相同。
- S5：新仓库与 scry `main`（`4474a0cd`）编译产物在路径归一化后 171/172 一致（差异为 `normalize.ts` 拆出 `normalize-sdk.ts`）；新仓库为唯一发布源，不重发 `0.2.98`。

## 9. 风险

- **消费方用了没列出来的路径或命令**：契约测试只覆盖 §3 的已知用法。trade-telemetry 钉死版本，升级时跑它自己的测试兜底。
- **`normalize.ts` 拆分引入差异**：靠它的全部测试和行为对照兜底；有差异就改拆法，不改行为。
- **两边的 Provider 解析逐渐不一样**：预期结果，不算缺陷。出处清单记着来源提交，需要时可以对照。
- **白名单期间有人往 CLI 里加新的 App 依赖**：PR A 先合入，只能缩的白名单会挡住。

## 10. 维护者决定

已定：

1. trade-telemetry 的用法：已按它的当前主干核对，结论见 §3。
2. `exports`：推迟到搬完仓库之后单独做。
3. 副本目录名 `src/core/turn-recorder/common/`：同意。`mcpguard` 的命令行入口放在 `src/shared/mcpguard/`。
4. 搬走以后，App 修 Provider 解析不需要提醒 CLI 一侧。
5. PR A 先单独合入：同意。

待定：

6. 新仓库的名字。建议 `scry-turn-recorder`，与包名一致；用 `git filter-repo` 保留 `src/cli`、`src/core/turn-recorder` 的历史。仓库需要维护者先建（TODO 第 57 行）。
7. 剪枝移到新仓库里做，是否同意。
