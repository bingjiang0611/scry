# scry · verification

按任务读取相关小节，不要求每次全文读取。代码块与行内路径均相对仓库根；命令执行前核对实际文件和 package scripts。当前根指南见 [AGENTS.md](../../.agents/AGENTS.md)。

## 测试维护纪律

- 手机端操作与验收不使用模拟器或仿真设备；需要操作手机时，直接使用 `ictrl-phone-control` skill，通过 iCTRL 操作真实手机。真机或 iCTRL 不可用时，明确报告阻碍，不改用模拟器，也不将未执行的验收标为通过。
- 先按业务/权限合同写验收场景；关键回归证明一次旧实现或故意破坏保护时失败。测试可以由 AI 维护，但删断言、改预期、skip、扩大超时必须说明依据；首次失败不能被重跑通过抹掉。
- 本地 focused 使用 `npm run test:unit -- <test-files>`；`npm test` 是 unit 与 shell 的复合入口。合入沿用现有 CI，macOS gate 同时执行 `npm run test:renderer:ui`（含 Credits），避免有脚本却没有门禁。
- DOM/事件问题走现有隔离 Electron fixture；CSS 源码、SSR 或程序化 `.click()` 不单独证明 cascade、坐标命中与焦点行为。main IPC 拒绝测试必须触发生产注册 wrapper 并证明特权 listener 未执行，不能只看 iframe 没有 preload API。
- shell fixture 按参数记录并检查 argv 边界及退出码，不能用 `$*` 展平后 grep 证明含空格路径正确。持久化、SQLite 与 Provider transport 优先复用现有真实临时目录/本地进程测试，不绕过本次风险边界。
- `P0_PROBE`、`P1_PROBE`、`BILLING_ADMIN_REAL` 默认关闭；真实探针仅在明确账号/费用授权后执行，使用临时 workspace/HOME/配置与凭据 allowlist，结束后确认进程收敛再清理。不得在当前开发仓库直接驱动真实 Agent。
- 超时先调查 fixture、资源争用和子进程收敛，不先加 sleep/retry。报告具体环境、执行范围、skip、首轮失败及未验证项；组件 smoke 不等于完整 App 或真实 Provider 验收。

- `npm run test:coverage` 是 Node CI 的 unit/contract 入口，同时保存覆盖率报告。对比固定源码与测试范围；并行 WIP、focused 与 full 的数字分别报告。报告目录不能复用源码/备份目录，细节见[覆盖率与 fixture 隔离](#覆盖率与-fixture-隔离)。

## 测试约定

- 测试与实现 colocate 为 `*.test.ts` / `*.test.tsx`；Provider wire 差异使用 fixture/contract test，不用 shared mock 抹平。
- Provider 发现链路同时覆盖 fast/full 两阶段探测、版本探测超时收敛和已保存的自定义 Profile；扫描中不展示中间卡片，完整结果一次展示。
- trust、permission、path、IPC 和 deletion 逻辑同时测试 allow 与 deny/mismatch/stale 路径。
- evidence 测试要覆盖真实空值、不可观测、partial、重复和乱序，不只测完整 happy path。
- Recorder 测试覆盖 crash fence、原子写、lock recovery、duplicate event/Stop、cursor 与 corrupt record。
- 不用固定 sleep 掩盖竞态；等待 receipt、事件、进程退出、文件原子出现或 queue drain。
- 自动化 Electron 测试默认不显示窗口、不激活 App、不抢系统焦点。
  - 完整 App fixture 设置 `SCRY_TEST_APP=1`，renderer ready、启动兜底和 second-instance 均不得显示窗口。独立 fixture 在 macOS ready 前设置 `app.setActivationPolicy('prohibited')`，窗口全程保持 `show: false`；需要后台动画帧时仅为测试关闭 `backgroundThrottling`。`showInactive()` 仍会显示窗口，不能用于默认自动测试。
  - 使用 `scripts/hidden-electron-windows.cjs` 在创建窗口前安装检查：拦截显示/原生焦点调用并失败退出，不先弹窗再隐藏。完整 App 的 `node scripts/external-links-smoke.mjs` 检查启动各路径全程隐藏、后台动画帧及原生坐标输入。
  - 保留 Chromium 原生输入与页面内焦点检查，不用 `win.focus()`。后台测试不等于前台 OS 焦点/Dock 验收，确需此类验收时先征得用户同意。LLM 面板原生隐藏/恢复刷新验收保留在 `node scripts/session-capability-ui-smoke.mjs --performance-only --native-visibility`，仅获准弹窗后运行；默认测试明确报告该项 `not-run`，不冒充原生可见性验收通过。
  - Dock attention 专项运行 `node scripts/electron-security-smoke.mjs --dev-question-only --foreground`。未传 `--foreground` 时在启动 App 前拒绝执行，不删减焦点/角标断言。
  - 崩溃重载后的会话级恢复（真实 Provider 一轮 + `forcefullyCrashRenderer`）用 `npm run smoke:session-restore`。它跑真实轮次、消耗 Provider 额度，因此不进默认门禁；默认 `smoke:electron` 只覆盖夹具级恢复（侧栏 tab、工作区、重启提示）。
- 当前仓库没有 ESLint/Prettier 命令，不要发明不存在的门禁或做大范围无关格式化。

迭代时运行最小相关检查：

```bash
npx vitest run src/main/providers/codex.test.ts
npm run typecheck
npm run build
```

## 覆盖率与 fixture 隔离

- 并发 harness 的整图绑定检查运行 `npm run check:harness-bindings`：检查 session-concurrency 全部源码及 trace launcher / Electron entry，保留 TypeScript 源码依赖图、DOM 声明和缺失绑定负对照。它是 Node CI 中独立的必需步骤，失败仍阻止 `Check`；不再计作 5 秒 Vitest 用例，也不替代真实 Electron 或性能验收。修改这些 harness 时同时运行此命令。
- `npm run test:coverage` 使用与 Vitest 匹配的 V8 插件，统计 `src/` 生产 TS/TSX；仅排除测试、benchmark 与类型声明。Node CI 用这一次运行替代普通 unit run，并上传 `coverage/`，不重复跑两遍套件。
- 定向报告：`npm run test:coverage -- src/main/git.test.ts src/main/providers/pi-lifecycle.test.ts`。定向报告不是全仓覆盖率；对比必须固定源码、测试范围和工具版本，不能把其他并行 WIP 的变化归功于本次测试。
- `--coverage.reportsDirectory=<独立目录>` 会清理原报告目录；禁止指向源码或基线备份。默认 `coverage/` 已忽略。
- Git fixture 隔离宿主 config、hooks、模板和仓库定位环境，但保留临时仓库本地 config，以便真实验证恶意 filter/hook 的防护。Pi lifecycle fixture 固定测试 Node/HOME，只有专门的 Node 探测测试才控制探测边界；RPC 和进程退出仍走真实子进程。
- 覆盖率只用于寻找缺口，不等于验收成功。尤其不得把 malformed wire、未确认退出、丢失快照或超时改成成功空结果来提分。
- 每个 Vitest 文件经 `src/test-support/user-home-isolation.ts` 拿到自己的临时 `HOME` 与 `SCRY_GRANT_DIR`：recorder grant、CLI 更新状态和 Provider 配置发现都从 `HOME` 推导路径，继承真实环境会把测试写进开发者的 `~/.scry/grants`。同一文件还快照真实 `~/.scry`，规则按环境分开：`CI` 下任何新增、修改、删除都让该文件失败；本地只有能归因到测试（授权文件里的工作区在本轮临时根目录或系统临时目录下）才失败，归因不到的真实会话、其他 checkout 与并发写入只在整次运行结束时汇总告警一次。删除的条目读不出工作区，按归因不到处理。成本每文件约 10ms（两次快照加一个临时目录，全量约 10s）。`~/.pi` 会话文件太多不计入，只靠 `HOME` 隔离；`SCRY_TEST_GUARD_DIR` 可把被监视目录换成 fixture，供守卫自身用例使用。需要断言落点的 fixture 仍显式传 env，用 `src/test-support/isolated-env.ts` 把 fixture 根目录当 `HOME`。
- Vitest 的全局 setup 先创建一个运行根目录，子进程继承它；每个测试文件再分配自己的 HOME，全局 teardown 汇总告警后清理根目录。临时路径用 `realpath` 统一 macOS 的目录别名。守卫不跟随符号链接，也不把子项变动导致的目录 mtime 当作第二处泄漏；本地归因检查同时比较原始规范化路径和可解析的真实路径。一次文件检查可能同时报告无法归因的告警和已归因的失败。

- ABAB 和 counter 基线使用候选提交的冻结 Vitest 配置，也会复制其 `src/test-support/`，让尚无这些文件的基线能启动。这些文件不在性能 harness 哈希中；变更隔离方式时须重新核对对照条件，不能只凭哈希相同就认定测量等价。

## 验证与交付

### 任务收敛与验证成本

- **锁定终点**：开工先明确本次目标、完成条件与授权范围。只处理阻碍目标的必要问题；无关优化、重构和基础设施另列待办，不以测试完成替代实际交付。
- **先证伪再投入**：长测或大改前写明假设、最小区分实验及结果对应的下一步。先用 focused 回归或定向测量验证方向，再扩大实现和验证。profile、高负载与同构建波动只是线索，不足以认定根因或排除产品回归。
- **分层验证**：开发中先跑受影响测试；候选稳定后集中执行所需全量 coverage、UI、构建和安装。列清已有流水线包含的检查，避免手动重复；不得跳过强制门禁。定稿后有修改，按影响补验，不一律全重跑，也不一律沿用旧结果。
- **证据跟随版本**：记录 revision、相关 dirty diff、产物、环境、命令、范围、退出码、耗时及完整日志路径。复用前核对改动是否影响该证据；旧通过不能冒充当前端到端通过。复盘区分实测与估算、累计耗时与并行墙钟时间，不编造耗时或次数。
- **提前检查约束**：先确认实际仓库、分支、工作区、路径、package scripts 和文件大小；读回当前状态，不沿用旧会话结论。单文件超过 20KB 时 pre-commit 只提醒、不拦提交；新代码仍优先按职责拆分，不压缩代码凑大小。
- **先按影响选择验证范围**：以本次实际改动为准，不因仓库已有并行 WIP 扩大验证。说明文档、设计方案和 Agent 指导文件属于纯文档；可执行脚本、构建/运行配置及参与产物生成的内容按代码处理，不只看文件扩展名。混合改动按受影响的代码路径验证。

默认选择能证明本次改动的最小验证，不把完整发布门禁作为每次小改动的前置条件。仅当用户要求预览、改动涉及 UI/交互或需要真实 App 验证时，启动包含当前改动的开发版本；CLI、脚本和非界面逻辑改动不默认启动。用户明确要求不启动时遵循请求。供用户检查时使用正常用户数据和工作区；自动化测试、破坏性验证或用户明确要求隔离时才使用临时数据。

### 纯文档或 Agent 配置

- **纯文档/Agent 指导文件**：仅对本次改动运行 `git diff --check`，核对涉及的引用路径、命令、合同与边界；默认不跑 unit、typecheck、覆盖率、性能或发布 gate，不构建、打包、安装 App/CLI，不升版本。用户明确要求额外验证或产物时才执行相应流程。

```bash
git diff --check
```

同时核对 Markdown、引用路径、命令、Provider/安全边界与版本示例。纯文档不构建 App/CLI、不升版本。

### 普通代码改动

- 普通代码：运行受影响测试及本项目对应 type/lint/build 检查；以验证参考的普通代码小节为准，不把全量发布 gate 套到小改动。

开发中运行受影响测试；普通 App 代码交付前至少运行：

```bash
npx vitest run <affected-test-files>
npm run typecheck
npm run build
git diff --check
```

- 修改 conversation 原生归属、启动恢复或旧入口阻断时追加 `npm run test:conversation:ipc`：隐藏的隔离 Electron 通过生产 preload/main IPC 验证，使用测试 Provider 入口收据与正对照，不访问真实账号；该检查也纳入 macOS `test:renderer:ui`。
- 修改 workspace Hook 时追加 `npm run test:shell`。
- recorder Core、CLI、integration 或 npm 包的普通改动先运行受影响合同测试及必要的 `npm run build:cli`；跨公开合同的高风险改动或准备 CLI 分发时才运行 `npm run check:cli-release`。
- 修改 packaging、preload、native dependency、resource allowlist 或 Electron security 时，macOS 追加 `npm run pack:artifact`；Linux 按下节运行对应产物检查与 focused smoke，不把 macOS 通过当作 Linux 通过。
- 本机 ignored 的 `.claude/`、`.agents/` 等 Agent 目录可能污染 Vitest 自动发现；应限定到项目自有 `src/`、`scripts/` 测试或在 clean checkout 运行，不要删除用户配置来让测试通过。

### Linux 验证与交付

macOS 与 Linux 是共享代码的维护目标。跨平台边界、共享 UI、原生依赖或打包变更，应在两端运行受影响检查；纯平台专属改动说明为何另一端不受影响。不要求每次小改动跑完整发布流程；无 Linux 环境时保留未验证项和目标机/CI 验证动作，不伪造通过。

Linux 产物检查流程（仓库根、已安装依赖的 Linux 环境）：

```bash
./node_modules/.bin/electron-builder install-app-deps
npm run build && npm run build:cli
node scripts/run-electron-builder.mjs
npm run check:packaged-app
# 涉及 pacman、桌面入口或准备 Linux 分发时：
SCRY_RELEASE_BUILD=1 node scripts/run-electron-builder.mjs
npm run check:pacman-package
```

- pacman 构建/检查需要 `bsdtar`（Ubuntu 包名 `libarchive-tools`，Arch 为 `libarchive`）。`packaged-linux` CI 检查解包 App 与 pacman 元数据，并在 Xvfb + setuid `chrome-sandbox` 下用真实 Electron 跑 `daemon-config-smoke` 与 `daemon-mode-smoke`：先开发布局，再用 `--app dist/linux-unpacked/scry` 驱动打包产物，核对 daemon/supervisor 的可执行文件与 app.asar 入口、终端录制和 run 输出 worker、宿主 CLI（凭据为 smoke 专用编码）；不包含 GUI/Hyprland 或真实密钥环验收。macOS 打包产物用同一命令加 `--app <Scry.app>/Contents/MacOS/Scry`。
- 当前 `npm run pack:artifact` / `npm run pack` 会调用整套 `smoke:electron`，其中 `scripts/desktop-remote-host-smoke.mjs` 仍按 macOS 布局取可执行文件；它们不是 Linux 全套可用入口。需要改该 smoke 时适配共享布局并补 Linux 验证，不能静默 skip 或声称整套通过。
- Linux 显示环境与 Chromium sandbox 可用时，运行 `node scripts/electron-security-smoke.mjs`；无桌面但有 Xvfb 时可用 `xvfb-run -a node scripts/electron-security-smoke.mjs`。不使用 `--no-sandbox` 或默认禁用 GPU；fixture 环境配置不写进产品默认值。
- Xvfb 下动画可能 pending。布局坐标、视觉动画、原生命中与焦点是不同证据；布局检查不得冒充视觉/交互验收，也不得删除共同布局断言来消除平台失败。
- headless wlroots 的 `app_id` 检查只证明运行时标识；Hyprland 窗口关联、中文输入、分数缩放、真实密钥环、安装/升级/卸载仍需目标机。Provider 真实请求另需账号/费用授权。
- Linux 不运行 `install:mac:dev`。生成包不等于安装；`sudo pacman -U <本次已检查的包>` 属于系统级变更，须获明确授权。报告 OS/架构、产物版本、实际检查及未验证项；容器 arm64 结果不证明 Arch x86_64 可用。

背景与历史证据：[技术方案](../research/linux-omarchy-technical-plan.md)、[本地验证记录](../research/linux-omarchy-local-verification.md)。历史记录不能替代当前版本验证。

### UI / 交互修复验收

- UI 修复：记录原始操作、预期及相邻路径，补 focused 回归，在当前版本真实 App 重放；构建/自动测试与真实交互结果分别报告。截图/设备/Provider 不可用则明确未验证。

- 修改前明确用户原始操作步骤、预期结果和受影响的状态转换，不只修截图中的单一状态。按本次范围检查首次/连续多轮发送后立即停止、原生 turn ID 尚未建立/已建立，以及侧边栏开关、固定/悬浮摘要、滚动与焦点等相邻路径；保留 Provider 差异。
- 把原始复现步骤和最容易回归的相邻操作补成少量针对性用例；涉及事件顺序或 UI 接线时，不能仅靠纯函数测试证明交互正确。再次收到“仍不行”时先补全遗漏的状态或时序，再修复并补回归用例。
- 在包含当前改动且 main/preload/renderer 版本一致的 App 上重放原始操作，确认目标行为与相关反向操作；构建成功或 App 已启动不等于原问题已验收。
- 交付分别说明编译/构建、自动测试、原问题真实交互验收的结果与实际范围。截图/观察失败、Provider 不可用或未执行时明确标注，不把前两项写成真实验收通过；这些 focused 用例不额外触发全量发布门禁。

### 完整 CI / 发布门禁

- 跨核心安全/持久化边界、高风险合入或发布：读取验证参考中的扩大/完整 gate 与发布小节；真实外部操作、成本和设备授权不可由本地测试替代。

以下情况才运行完整套件：用户明确要求；改动跨越 Provider/trust/persistence/recorder/IPC/packaging 多个核心边界；准备高风险合入；或构建可安装/正式发布版本。

```bash
npm run typecheck
npm test
npm run build
npm run check:cli-release
npm run pack:artifact
git diff --check
```

完整 gate 对应 Node 22 App、Node 20/22/24 CLI compatibility 和 macOS packaged Electron security smoke。涉及真实 Provider、OAuth、账号、MCP server 或平台行为时另做 L3，并明确哪些未执行。

## 版本、打包、安装与发布

App 与独立 CLI **分别版本化**；不要默认每次 App 修改都升 CLI，也不要漏升实际改变的分发面。

- 纯文档/Agent 配置不产生新 App/CLI 产物，不为此单独升版本。
- 普通 App 源码提交不自动升版本；准备新的可安装版本或正式发布时，源码冻结后才升一次根 `package.json` version，并重新跑完整验证与打包。
- 普通 CLI 源码提交不自动升版本；准备分发包含 CLI 合同、命令、integration 或 npm 包内容变化的新版本时，源码冻结后统一升一次 `packages/turn-recorder-cli/package.json` version，同步 README/安装示例并执行 `check:cli-release`。
- 如果同一改动同时影响两个分发面，分别判断并分别升版本；两者无需强行相同。
- README 中的 CLI 安装版本必须与 CLI package 当前版本一致，避免复制陈旧命令。

开发目录包：

```bash
npm run pack:artifact
```

`run-electron-builder.mjs` 在打包前强制按目标 Electron ABI 重建 `better-sqlite3`/`node-pty`，并在 Electron 里实际建一次库；这步失败就停止打包，避免产出 SQLite 静默降级成 `unavailable` 的包。代价是打包会把 `node_modules` 的原生 ABI 换成 Electron，之后再跑 Node 单测需 `npm rebuild better-sqlite3 node-pty`。

默认不安装。用户要求安装、准备可安装版本或正式发布时，必须安装并检查同一产物：

```bash
npm run install:mac:dev
```

正式签名/公证安装：

```bash
npm run install:mac
```

正式路径要求 Developer ID Application/`CSC_LINK`、Team ID 与 Apple notarization credentials；安装器会验证 bundle id、App/CLI version、签名、Gatekeeper、staple 和 Team ID 后再原子替换 `/Applications/Scry.app`。不要手工覆盖 App。

独立 CLI 有两条发布路径，包名与 registry 都不同，不要混用：

```bash
# 公开 registry，包名是仓库清单里的 scry-turn-recorder
npm run publish:cli

# 内网 registry，包名是 @ali/scry-turn-recorder
npm run publish:cli:internal                  # 默认只 dry run：暂存、列 tarball 内容、停下
npm run publish:cli:internal -- --publish --tag next --expected-sha256 <hex>   # 真发布到 next，并回读版本与 dist-tags
npm run publish:cli:internal -- --promote --expected-sha256 <hex>              # 把已发布版本的 latest 指向它（单独一步）
```

内网发布不能直接用 `publish:cli`：它会发成不带作用域的公开名。这段过去靠手工在临时目录
改 `package.json` 的 `name`、README 安装行与 `publishConfig` 再 `npm publish`，漏一步就会发错包。
`scripts/publish-cli-internal.mjs` 固定了这一步：复制 `dist` / `integrations` / `docs` / `README.md`
到临时目录，`name` 改成 `@ali/scry-turn-recorder`，写入 `publishConfig.registry`，把 README 安装行
指向 scoped 名，去掉在临时目录里会失效的 `prepublishOnly`，再 `npm publish --ignore-scripts`。

前置条件：`npm run build:cli` 已经跑过（`dist` 缺失或陈旧时脚本拒绝发布），`check:cli-release`
已在 CI 与本地各跑一次（脚本用 `--ignore-scripts`，不会再跑生命周期门禁），目标版本在 registry
上尚不存在（`--force` 才允许重发同版本）。通过环境变量 `SCRY_INTERNAL_REGISTRY` 指定内部 npm 源，
可用 `--registry` 覆盖。发布后必须回读 `npm view <包名>@<版本> version` 与 `dist-tags`。
不要从陈旧 `dist` 手工 `npm publish`。

`--publish` 必须显式写 `--tag next`：省略就直接退出非 0，不会调用 `npm publish`。把 `latest`
指向某个已发布版本只能走 `--promote`，并且同样要求校验和与已发布 tarball 一致；`--promote`
与 `--publish` 不能同时出现。0.2.97 那次候选发布就是因为省略 `--tag` 被 npm 默认打成 `latest`，
十一秒后才改回。

**桌面端不再打包记录器 CLI，最低配套版本是 0.2.98。** `electron-builder.yml` 只保留宿主 CLI
`bin/scry-host`；记录器由独立 npm 包安装，App 启动 Provider 时只设置 `SCRY_LAUNCH_CLIENT=scry-app`。
发版说明里要写明这个下限，并提醒已执行过 `scry init` 的工作区用独立 CLI 重新 init：
旧 hook 若仍指向 App 包内的 CLI，会按 skip 退出、不再产生记录。

完成对应验证后，Agent 默认主动执行[本地提交前自查](pr-workflow.md#local-preflight)，检查需求与批准、范围、风险、验证证据以及完整 diff / 暂存区；无需用户再次提醒。处理发现的问题后，在任务分支只提交本任务改动，并在交付中简述自查结论与未验证项。随后按 [PR 工作流](pr-workflow.md) 推送任务分支并开 PR，避免混入已有无关未推送提交。开 PR 或推送新提交后按 [开 PR 后跟进审查](pr-workflow.md#pr-review-followup) 等 review-kit 评论、处理并回填，拿到 `REVIEW_HANDLED` 前不能把任务当作完成；合并须用户明确要求。本地自查不替代正式 PR 分诊或独立评审。
