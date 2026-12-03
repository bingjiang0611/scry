# P11 · 记录器独立成仓库（W24）

状态：设计草案第 2 版（2026-12-03，已按评审修订），§10 的决定待维护者确认。

前置：P10（#262）和 W23-C（#264）已经让 App 完全不依赖记录器。本设计处理反方向：记录器仍然依赖 App 的代码。

## 1. 目标与非目标

**目标**：`scry` CLI（包名 `scry-turn-recorder`，内部源 `@ali/scry-turn-recorder`）只依赖自己的代码和 Node 内置模块，可以整体搬到独立仓库。发布出来的包行为不变，消费方正在用的路径和导出不变（§3）。

**非目标**：
- 不改记录格式、命令行为、hook 协议或上传方式。
- 不改 App 的行为。`src/main`、`src/shared` 里被复制的文件原样保留；App 侧只有 S0 的 `mcpguard` 搬家和 F1 两处改动。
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

trade-telemetry 的用法取自它的评审镜像仓库（2026-11-15 的快照，当时钉在 0.2.72；镜像里包名和命令名被替换过，下面换回真实名字）：

| 用法 | 位置 | 经过 Node 包解析吗 |
| --- | --- | --- |
| `require.resolve('<包>/package.json')`，再读 `version` | uploader、发布 CI | 是 |
| 按文件路径执行 `<包目录>/dist/cli/scry.js` | uploader、shell hook、Python hook、打进运行时目录后的自检 | 否 |
| `import(require.resolve('<包>/dist/core/turn-recorder/commit-environment.js'))`，调用 `recordUploadEnvironment(root, id, env)`，读返回值里的 `SCRY_TURN_UPLOAD_ENABLED` | uploader | 是 |
| 命令：`scry version`（输出必须等于 `package.json` 的版本号）、`scry init --workspace <dir> --json`，以及其他输出 JSON 的命令；环境变量 `SCRY_CLI_PATH` | uploader | — |
| `dependencies` 里钉死精确版本 | `uploader/package.json` | — |

结论：

1. trade-telemetry 钉死版本，只有它自己升版本时才会看到变化。到目前为止的 #262、#264 没有改包的产物。
2. 它用到的三条路径（`package.json`、`dist/cli/scry.js`、`dist/core/turn-recorder/commit-environment.js`）在 S3 里**不移动**。`commit-environment.ts` 只依赖同目录的 `io.ts` 和 `node:path`，不涉及被复制的文件。
3. S3 会移动的是 `dist/shared/*`、`dist/main/*`。镜像里没有任何地方引用这两个目录。
4. 唯一可能弄坏它的改动是给包加 `exports`：一旦加了，没列出来的深层路径（包括 `package.json`）都会解析失败。所以 `exports` 必须带兼容条目，并且由消费方契约测试守住（S2）。

以上是镜像快照的结论。trade-telemetry 当前主干是否多了别的引用，需要维护者确认（§10）。

## 4. 为什么复制

**复制不会造成记录格式分叉。** App 不写也不上传 turn record；生产代码里只把 `AgentTurnRecord['status']` 当类型用。往服务端送记录的只有 CLI，复制后记录格式只由 CLI 那一份决定。

**真实成本是 Provider 解析要维护两份**（`normalize*.ts`、`danger.ts`）。Provider 的格式一变，两边分别修。这是工作量，不会让两边结果互相矛盾：各自只对自己的产出负责。

**不选共享包**：共享包会把 App 和 CLI 重新绑到一个发布节奏上，等于撤回 W23-C 的决定。

## 5. 方案

先做能机械核对的复制，剪枝不在 W24 里做。

### S0 前置清理（不改包的产物）

- `src/cli/mcpguard.ts` 和 4 个测试搬出 `src/cli`（目标目录见 §10），`tsconfig.cli.json`、`tsconfig.node.json` 跟着改。
- 删除 §2 里够不到的 4 个记录器文件及其测试。删除前后 `build:cli` 的产物文件列表和内容必须一致。
- W23-C 的 F1：`scripts/concurrent-performance.mjs` 拆成只测 App，删掉 `src/daemon/supervisor.ts` 透传 `SCRY_CLI_PATH` 的那段。必须在 S5 之前完成。

### S1 反向边界脚本

新增 `scripts/recorder-import-boundary.mjs`，规则与 `app-import-boundary.mjs` 对称：

- 扫描 `src/cli/`、`src/core/turn-recorder/` 的全部文件（含测试、夹具、bench）和 CLI 侧脚本。
- 允许：这两个目录内的相对路径、`node:` 内置模块；测试和夹具另外允许 `vitest`、`esbuild`。
- 其余算违规：指向 `src/main`、`src/shared`、`src/renderer`、`src/daemon`、`src/preload`、`src/host-runtime`、`src/test-support` 的相对 import，以及其他 npm 包。
- 白名单从现状开始（40 个文件，加 §2 列出的测试边），只能缩，过期条目算失败；`--strict` 时必须为空。
- 加进 CI，配测试，负向用例与 App 脚本相同。

### S2 消费方契约

- **契约测试**先于任何搬动合入。加在 `scripts/cli-package-smoke.mjs` 里（它已经把包 `npm pack` 后装进临时目录）：在安装目录里按 §3 的写法逐条执行：解析 `package.json` 并读版本；执行 `dist/cli/scry.js version` 并比对版本号；`import` `commit-environment.js` 并断言 `recordUploadEnvironment` 是函数、对空数据目录的返回值不含 `SCRY_TURN_UPLOAD_ENABLED`；`init --workspace --json` 的输出能被 `JSON.parse`。
- **`exports`**（TODO 第 57 行的要求）：

  ```json
  "exports": {
    "./package.json": "./package.json",
    "./commit-environment": "./dist/core/turn-recorder/commit-environment.js",
    "./dist/cli/scry.js": "./dist/cli/scry.js",
    "./dist/core/turn-recorder/commit-environment.js": "./dist/core/turn-recorder/commit-environment.js"
  }
  ```

  第 2 条是以后推荐的稳定名字，后两条是现有深层路径的兼容别名。其他 `dist/*` 路径从此不对外。契约测试同时断言：兼容别名能解析，`dist/shared/*` 这类内部路径解析失败。
- 加 `exports` 对未知的深层引用是破坏性变化，是否现在加由维护者定（§10）。不加也不影响 S3：trade-telemetry 用的路径本来就不动。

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

`recorder-*`、`cli-*`、`b4v*`、`git-turn-diff-*`、`workspace-numstat-bench`、`publish-cli-internal*`、`measure-recorder-cold-window.mjs`、`replay-qoder-stop-samples.mjs`：指向 App 代码的 import 改成指向副本，并纳入 S1 的扫描。

### S5 搬仓库（S0–S4 合入并稳定后单独做）

1. 新仓库包含：`src/cli`、`src/core/turn-recorder`、CLI 脚本、`packages/turn-recorder-cli`、`tsconfig.recorder.json`、记录器的 vitest 配置和测试支持、`check-source-comments` 里与记录器有关的部分、反向边界脚本、CI（`cli-compat` 20/22/24、打包、契约测试、发布检查）。
2. 在新仓库构建与 scry 仓库**同一版本**的包，两边 `npm pack` 的文件列表和内容哈希一致后再切换发布源。
3. scry 仓库删除：CLI 代码和脚本；`package.json` 里的 `build:cli`、`check:cli-*`、`smoke:cli-package`；`ci.yml` 里 `node` 作业的记录器构建和打包、`cli-compat` 作业以及 `Check` 的 `needs`；`validation-changes.yml` 的记录器路径规则；`tsconfig.node.json` 和 `vitest.config.ts` 里的 `src/cli`；`check-source-comments` 和 `app-import-boundary` 里的记录器路径。README 指向新仓库。
4. CodeLens、trade-telemetry 取包的方式不变（包名、版本号不变）。

### 不在 W24 里做：剪枝

第 1 版想在复制时顺手删掉副本里用不到的代码（`runtime.ts` 族、`llm-performance` 等）。这会让「副本与原件一致」无法机械核对，所以移出 W24。搬完仓库后在新仓库里单独做，每次剪枝各自用行为对照验证。

## 6. PR 拆分

| PR | 内容 | 对包的影响 |
| --- | --- | --- |
| A | S0 清理 + S1 边界脚本（白名单为现状）+ S2 契约测试 | 无：产物文件列表和内容不变 |
| B | S2 的 `exports`（如维护者同意） | 只有 `package.json` 多一个字段 |
| C | S3 + S4：复制、出处清单、`check:cli-runtime` 收窄、白名单清零并切到 `--strict` | `dist/shared`、`dist/main` 换目录；对外路径不变 |
| D | S5：新仓库首发同版本包，scry 仓库删除 CLI | 发布源变化，包内容不变 |

## 7. 对 App 的影响

A 只动 `mcpguard` 的位置和 F1；C、D 不动 App 的运行代码。每个 PR 都要求 `app-import-boundary --strict` 为 0、`main-import-boundary` 可达数为 192。

## 8. 验收

- `node scripts/recorder-import-boundary.mjs --strict`：`violations=0, allowlisted=0`（PR C 起）。
- App 侧：两条边界脚本结果不变；PR C 的 `git diff --stat -- src/main src/shared src/renderer src/daemon src/preload` 为空。
- 测试：按文件对账，不用总数门限。出处清单里每个被复制的测试文件，复制后的用例数等于复制前；只复制了一部分的，逐条列出没复制的用例和理由。记录器原有测试一个不少。
- `npm run build:cli`、`npm run smoke:cli-package`（含 S2 契约测试）通过。
- 包对照：PR A 前后 `npm pack` 的文件列表和内容哈希一致；PR C 前后，除 `dist/shared`、`dist/main` 换目录和由此改变的 import 路径外，其余文件内容一致。
- 行为对照：同一组夹具（`src/cli/scry.test-fixture.ts`、Pi 集成夹具、记录器状态机夹具）在 PR C 前后各跑一遍，产出的记录在归一化时间戳和 ID 后逐字节相同。
- S5：新旧仓库 `npm pack` 产物一致。

## 9. 风险

- **消费方用了镜像里看不到的路径**：契约测试只覆盖已知用法。靠 §10 第 1 项的确认，以及 trade-telemetry 钉死版本、升级时跑它自己的测试来兜底。
- **`normalize.ts` 拆分引入差异**：靠它的全部测试和行为对照兜底；有差异就改拆法，不改行为。
- **两边的 Provider 解析逐渐不一样**：预期结果，不算缺陷。出处清单记着来源提交，需要时可以对照。
- **白名单期间有人往 CLI 里加新的 App 依赖**：PR A 先合入，只能缩的白名单会挡住。

## 10. 维护者决定

1. trade-telemetry 当前主干对记录器包的引用是否仍是 §3 那几条？（我只能看到 2026-11-15 的镜像。）
2. 现在加不加 `exports`？建议加，条目如 S2。
3. 副本目录名：`src/core/turn-recorder/common/`？`mcpguard` 搬到哪里？
4. 新仓库叫什么；是否用 `git filter-repo` 保留 `src/cli`、`src/core/turn-recorder` 的历史（建议保留）。TODO 写明仓库需要维护者先建。
5. 搬走以后，App 修 Provider 解析时要不要提醒 CLI 一侧？建议不要求。
6. PR A 是否可以先单独合入？建议可以，它不改包的产物。
7. 剪枝移到新仓库里做，是否同意？
