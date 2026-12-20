# `scry-dev`：面向 Agent 与开发者的 Scry 开发侧 CLI 技术方案（v2 · 评审修订版）

- 状态：已完成首轮对抗评审（Codex `gpt-6.3-astra`，基于当前源码实测与核对），已按全部 P0 / P1 / P2 关键结论大修，待维护者拍板后实施。
- 范围：**仅开发侧 CLI**（留在源码仓库内，绝不随 `Scry.app` / Linux pacman 包分发）。产品侧无界面 CLI（如 `scry-ctl`）另案设计，不混入本方案。
- 交付策略：**一次性交付完整版**（内部按 5 个核心职责模块清晰解耦、逐模块独立单测与对抗验收）。
- 权威边界：[.agents/AGENTS.md](../../.agents/AGENTS.md)、[docs/agent/verification.md](../agent/verification.md)、[docs/agent/acceptance-and-handoff.md](../agent/acceptance-and-handoff.md)、[verify-scry](../../.agents/skills/verify-scry/SKILL.md)。本方案不弱化任何安全、证据或打包红线。

---

## 1. 背景与痛点

当前仓库没有统一的开发侧 CLI。开发和自验能力散落在 63 个 npm script（`package.json`）、253 个顶层 `scripts/*.mjs` 脚本（另含若干 `.sh` 与子目录模块）和多份操作手册里。Agent 每次开发或验收 Scry 都会重复踩 6 个坑：

1. **隔离测试实例启动易错**：手拼环境清洗、`/tmp` 短路径（macOS `local.sock` / `enroll.sock` 硬上限 100 字节，`src/daemon/local-channel.ts`、`src/daemon/local-enrollment.ts`）、`SCRY_TEST_APP=1`、`SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`、预置 `projects.json`、空闲 CDP 端口、就绪确认与按身份清理。
2. **Node 与 Electron 原生 ABI 冲突**：实测本机 Node 22（ABI 127）与 Electron 42（ABI 146）下，`better-sqlite3` 不能互通，且 `require('better-sqlite3')` 在构造数据库前不会报错；`node-pty` 则是 N-API 双端可用。原地反复 `npm rebuild` / `electron-rebuild` 既慢，又会破坏并行运行的 Vitest 或测试 daemon。
3. **真实 Provider 调试缺少一等入口**：`scripts/rewind-provider-smoke.mjs`、`scripts/session-restore-provider-smoke.mjs` 各自维护临时启动脚本；没有统一命令能直接用本机已登录 Provider 跑对话、看 pending question、等待结算、查归档与证据。
4. **短命 CLI 丢失观测与状态**：一次性 CDP 连接抓不到 reload/crash 之前的历史 console 与异常；`orchestration.db` 由活跃 daemon 以 `locking_mode = EXCLUSIVE` 独占打开，直接连库会卡住或误报无数据。
5. **状态读写、故障注入与副作用核对全靠临时脚本**：每次验收都要现写 SQL、文件读写、故障 marker 和多处证据拼装脚本。
6. **变更验证路径难发现**：`scripts/electron-security-modes.mjs` 等脚本藏着十几种组合参数和前置依赖，Agent 容易漏跑或误判 CI 范围。

---

## 2. 核心设计原则与硬边界

遵循「**隔离测试沙盘内大胆放开（全量可读可写、零多余限制），真实数据/打包/证据真实性严格兜底**」：

### 2.1 在隔离测试实例内全面放开的能力
- 任意 typed preload RPC（`window.scry.*`）、CDP `eval` 与异步表达式；
- 真实 Provider 调用（支持多 Provider 与多实例并行）、`smoke` 确定性夹具与 `none` 模式；
- 独立无界面 daemon 直连 `local.sock` 原始协议调用与持续订阅；
- 测试 `userData` 内文件直接读写删、SQLite 原始查询与事务写入（含离线协调写 `orchestration.db`）；
- 完整故障注入生命周期（`fault arm/status/release/clear`）与崩溃/冷重启复现；
- 绑定显式指定的外部工作区；`stop --keep-data` 保留实例继续离线排查与重拉。

### 2.2 只保留 5 条不可妥协的硬护栏
1. **绝不进打包产物**：三层防线（源码 import 边界 + 合成包单测 + macOS/Linux 真实产物 `app.asar` / `resources/bin/` / pacman 清单检查）。
2. **真实生产 `userData` 写保护**：默认操作 `/tmp/scry-dev-*` 隔离目录；显式传 `--target-real` 指向真实用户数据目录时**仅允许只读查询**（`inspect`/`state inspect`/`logs`/`db query`），任何写/删/停/崩溃命令一律返回退出码 `4` 拒绝。
3. **进程身份严格重验**：记录 App、supervisor、daemon 及派生进程的完整 `identityKey`（复用 `scripts/b4v/process-identity.mjs`：`pid:lstart` / `pid:linux:boot_id:starttime`），发信号前逐 PID 重验，绝不用模糊 `pkill`；进程扫描不可用时返回 `unverified`，绝不谎称零残留。
4. **保留 GPU 与 Chromium sandbox 默认开启**：遵守 `.agents/AGENTS.md`，默认不加 `--disable-gpu`，不弱化 sandbox；仅在显式诊断参数（如 `--disable-gpu`）下关闭并记录环境差异。
5. **证据语义与渠道诚实**：
   - 步骤级标注 `proofChannel`（`ui-pointer` / `preload-rpc` / `cdp-eval` / `daemon-rpc` / `sqlite` / `fs`），UI 发送失败绝不静默回退 RPC；
   - 保留产品证据等级（`exact` / `partial` / `unavailable` / `unknown`），不把未观测、独占锁阻断或 `accepted` 受理包装成“已完成/无变化”。

---

## 3. 架构设计（五层核心职责 + 薄命令层）

```mermaid
flowchart TB
  ENTRY["双入口: ./bin/scry-dev · npm run --silent devctl --"] --> CMD["单一命令定义层（派生 parser / help / schema / tests）"]

  CMD --> G1["doctor / abi / verify"]
  CMD --> G2["app / daemon"]
  CMD --> G3["ui / chat / fault"]
  CMD --> G4["state / db / evidence / inspect / timeline / watch / dump / assert"]

  G1 --> ENV["1. 构建与可并存运行环境管理"]
  G2 --> ENV
  G2 --> LIFE["2. 实例登记与生命周期状态机"]
  G3 --> LIFE
  G4 --> LIFE

  LIFE --> APP_P["测试 Electron App"]
  LIFE --> DAE_P["独立测试 Daemon"]
  LIFE --> OBS_P["实例级轻量 Observer（持续采集 console/异常/生命周期）"]

  G3 --> PROTO["3. 协议适配层（CDP 真指针 / Conversation / Daemon mTLS）"]
  G4 --> EVID["4. 证据聚合与只读/离线协调层（node:sqlite + archive + logs）"]

  PROTO --> APP_P
  PROTO --> DAE_P
  OBS_P --> LOGS["有界轮转观测日志（console / exceptions / lifecycle）"]
  EVID --> LOGS
  EVID --> DISK["SQLite / conversations / archive / workspace"]
```

### 3.1 模块与目录落点

遵循仓库单文件建议预算（约 20 KB 软预算，超限时按职责拆分），纯 `.mjs` 实现配 JSDoc + 独立 `tsconfig.dev-cli.json`（`checkJs: true`、`noEmit: true`）纳入类型检查：

| 路径 | 职责 |
| --- | --- |
| `bin/scry-dev` | 可执行入口（解析符号链接确定仓库 canonical 根目录，不依赖调用方 `cwd` 或 `PATH`） |
| `package.json` | 新增 `"devctl": "node scripts/dev-cli/index.mjs"` 与 `"typecheck:dev-cli": "tsc --noEmit -p tsconfig.dev-cli.json"` |
| `tsconfig.dev-cli.json` | 覆盖 `scripts/dev-cli/**/*.mjs` 的静态类型检查（不污染 `tsconfig.node.json` 的主程序范围） |
| `scripts/dev-cli/index.mjs` | 薄入口：规范化 `repoRoot` 与调用方原始 `callerCwd`，分发命令，统一 JSON/JSONL 输出与退出码 |
| `scripts/dev-cli/commands.mjs` | **单一命令定义表**：集中声明全部子命令、参数类型、默认值、示例、退出码，统一派生参数解析器、`--help`、`schema` 输出与契约测试 |
| `scripts/dev-cli/runtime-env.mjs` | **构建与可并存运行环境管理**：复用 `performance-build-id.ts` 语义计算输入摘要 + 原子构建 manifest；维护 `.cache/scry-dev-runtime/` 隔离 Electron 运行时（Electron ABI 原生依赖 + 按 `buildId` 快照的 `out/`），实现 Vitest 与 Electron/daemon 无冲突并发 |
| `scripts/dev-cli/abi.mjs` | 四象限真探针（Node/Electron × `better-sqlite3`/`node-pty`）、macOS `spawn-helper` 权限与签名核验、隔离依赖构建与显式 `abi to-node/to-electron` |
| `scripts/dev-cli/registry.mjs` | 跨 worktree 隔离登记表（`mkdtemp` 物理目录 + 别名索引 + `generation` + 实例级互斥锁 + 状态机 + 真实 `userData` 写保护） |
| `scripts/dev-cli/observer.mjs` | 实例级轻量只读观测子进程（持续挂接 CDP 捕获 console/异常/reload/crash，有界轮转写 `jsonl`，随实例清理） |
| `scripts/dev-cli/doctor.mjs` | 按需体检与 `--fix`（自动构编译、修复隔离 Electron 运行时、清失效登记项；`--hooks` 才显式安装 git hooks） |
| `scripts/dev-cli/app.mjs` | 测试 Electron App 启动/状态/重启/崩溃/停止/日志；支持 `real`/`smoke`/`none` 与 `real`/`staged`/`empty` |
| `scripts/dev-cli/daemon.mjs` | 独立测试 daemon（`standalone` 与 `supervised`）启动、完整环境构造、mTLS 握手验证、原始 `call`、长轮询 `subscribe` |
| `scripts/dev-cli/ui.mjs` | 基础 CDP 动作（复用 `app-driving.mjs` 与 `native-ui-pointer.mjs`）+ 语义动作 + `snapshot`/`console`/`eval`/`rpc` |
| `scripts/dev-cli/chat.mjs` | 完整 Conversation 协议流（`create/preview/send/wait/status/questions/answer/queue/controls/steer/stop/fork/rewind/delete`），兼容 `--via ui` 与 `--via rpc` |
| `scripts/dev-cli/fault.mjs` | 复用 `smoke-app-entries.mjs` 的故障注入全生命周期（`arm`/`status`/`release`/`clear`） |
| `scripts/dev-cli/state.mjs` | 隔离 `userData` 读写删（canonical + symlink 防逃逸）、脱敏快照与 `diff`、`seed`、`dump` |
| `scripts/dev-cli/db.mjs` | 基于 Node 22 `node:sqlite` 的安全序列化、`scry.db` 在线读写、`orchestration.db` 在线/离线协调读写（`--offline`）、`schema`/`explain`/`integrity` |
| `scripts/dev-cli/evidence.mjs` | 高价值聚合诊断：`inspect`、`evidence <runId>`、`timeline`、`watch`、`assert` |
| `scripts/dev-cli/verify.mjs` | 变更感知验证路由（覆盖暂存/未暂存/未跟踪/删除/重命名）、区分本地建议/预计 CI/合并必需门禁、自动读取 `package.json` 派生 `catalog` |
| `scripts/dev-cli/*.test.ts` | 配套单测与隔离集成测试 |

---

## 4. 关键技术设计（已逐条对齐真实源码合同）

### 4.1 构建校验与「可并存」Node / Electron 运行环境（解决 P0-1 ~ P0-4）

#### A. 真探针（禁止 `require()` 假通过）
实测 `node_modules/better-sqlite3/lib/database.js:45-49` 仅在构造实例时加载原生 binding。因此探针必须执行真实功能验证，返回 4 个独立状态：

| 依赖 | 探针逻辑 | 额外核验 |
| --- | --- | --- |
| `better-sqlite3`（Node & Electron 各跑一次） | `const db = new Database(':memory:'); db.prepare('SELECT 1').get(); db.close()` | 记录实际加载的 `.node` 路径与 `process.versions.modules` |
| `node-pty`（Node & Electron 各跑一次） | 实际 `pty.spawn('/usr/bin/true', [], ...)` 并校验退出码 `0` | 返回实际加载的 binding 路径（`Release`/`Debug`/`prebuilds`）；macOS 核验同目录 `spawn-helper` 可执行位与 `codesign --verify --strict`；Linux 不要求 `spawn-helper` |

只有探活全部通过的产物才允许写入缓存。当前 `node-pty` 若在 Electron 下已通过真探针，则**不参与多余重建**。

#### B. 默认「可并存运行环境」，不原地破坏共享 `node_modules`
为彻底允许 **Vitest（Node ABI）与测试 Electron/daemon（Electron ABI）同时运行**，且防止 `npm run build` 覆盖正在运行中的测试实例文件，`scry-dev` 在 gitignored 的 `<repo>/.cache/scry-dev-runtime/` 下维护隔离的 Electron 测试运行根：

```text
<repo>/node_modules/                     ← 保持系统 Node ABI（Vitest / 普通 Node 脚本随时可跑，互不踩踏）

<repo>/.cache/scry-dev-runtime/
├── abi/<platform>-<arch>-<libc>-e<electronVer>-abi<N>/
│   ├── manifest.json                    ← 原生依赖版本、SHA-256、探活结果
│   └── node_modules/
│       ├── better-sqlite3/              ← 仅隔离实际不兼容的 Electron ABI 原生包副本
│       ├── node-pty/                    ← 仅当 Electron 探活失败时才单独重建副本
│       └── <其他所有包> -> symlink 到 <repo>/node_modules/<pkg>
└── builds/<buildId12>/                  ← 按构建内容哈希快照的不可变运行根
    ├── package.json -> symlink
    ├── resources -> symlink 到 <repo>/resources
    ├── fixtures -> symlink 到 <repo>/fixtures
    ├── third-party -> symlink 到 <repo>/third-party
    ├── node_modules -> symlink 到对应 abi/.../node_modules
    └── out/                             ← 当前 build 的快照拷贝（macOS APFS 用 cp -c 零拷贝，其余平台递归复制）
```

工作机制：
1. Electron 与独立 daemon 以 `builds/<buildId12>/` 作为 `appPath` 启动（同时显式传 `SCRY_DAEMON_RESOURCES_PATH=<repo>/resources`）。由于 `out/` 是实体目录而非符号链接，Node/Electron 解析 `require('better-sqlite3')` 时沿目录树向上精准命中 `builds/<buildId12>/node_modules/better-sqlite3`（Electron ABI），而 `<repo>/node_modules/better-sqlite3` 纹丝不动！
2. 首次启动或依赖版本/Electron 版本变化时，自动在临时构建目录执行 Electron 原生重建 → 真探针验活 → 原子切换进 `.cache/scry-dev-runtime/abi/.../`（带文件锁串行化首次准备）。后续启动直接复用，无需反复切换 ABI。
3. 同时保留显式 `scry-dev abi status | to-node | to-electron`，供开发者偶尔想手动跑裸 `npx electron .` 时使用；若执行显式原地切换，使用基于真实 `node_modules` 目录的租约锁保护，不提供绕过活实例检查的危险 `--force` 覆写。

#### C. 可靠的构建新鲜度与 `app restart` 构建协调
- 复用 `src/main/performance-build-id.ts` 的输入内容哈希（遍历 `src/` + `package.json` + `package-lock.json` + `electron.vite.config.ts`，同时纳入删除文件与切分支变化），每次自动构建成功后原子写 `.cache/scry-dev-runtime/last-build.json`，校验全部必需产物存在：
  - `out/main/index.js`、`out/main/daemon.js`、`out/main/daemon-supervisor.js`、`out/main/host-cli.js`
  - `out/main/terminal-recording-worker.js`、`out/main/run-output-file-worker.js`、`out/main/transcript-parser-worker.js`
  - `out/preload/index.cjs`、`out/renderer/index.html`
- `app restart <id>` 构建协调规则：
  - 当前源码 `buildId` 与实例记录一致 → 默认只重启 App，保持 daemon 存活（如需连同重启加 `--with-daemon`）；
  - `buildId` 已变化（先自动重建新快照）→ 检查目标 daemon 是否有 `activeRuns > 0`：空闲则自动同步重启 daemon 避免 `daemon_version_mismatch` 拒绝接管（`src/main/daemon-supervisor.ts:73-85`、`src/main/daemon-client.ts:326-331`）；有活动 run 则明确返回冲突码 `5` 与活跃 `runId` 清单（显式 `--interrupt-runs` 才允许中断重启）。

### 4.2 三种启动模式与完整 Daemon 环境合同（解决 P0-5、P0-6、P0-14）

#### A. 显式三种启动形态
1. **完整测试 App（`app start`）**：启动 Electron，由 App 按产品路径拉起 supervisor + daemon。默认保留 GPU 与 Chromium sandbox（不默认传 `--disable-gpu`）；`--visible` 设 `SCRY_TEST_APP_VISIBLE=1` 展示真实窗口，默认隐藏（`app.setActivationPolicy('prohibited')`）。
2. **独立直启 Daemon（`daemon start`，默认）**：以 `ELECTRON_RUN_AS_NODE=1` 直接运行 `builds/<buildId12>/out/main/daemon.js`。
3. **托管 Supervisor Daemon（`daemon start --supervised`）**：以 `ELECTRON_RUN_AS_NODE=1` 运行 `builds/<buildId12>/out/main/daemon-supervisor.js`。

独立 / 托管 daemon 严格构造 `src/daemon/daemon-config.ts:18-63` 与 `scripts/daemon-launch-enroll.mjs:36-73` 要求的完整环境：
- 必填变量：`ELECTRON_RUN_AS_NODE=1`、`SCRY_DAEMON_STATE_DIR`、`SCRY_DAEMON_USER_DATA_DIR`、`SCRY_DAEMON_APP_PATH`（指向 `builds/<buildId12>`）、`SCRY_DAEMON_RESOURCES_PATH`（指向 `<repo>/resources`）、`SCRY_DAEMON_APP_VERSION`（取自 `package.json` 且与 bundle 内置 `__SCRY_APP_VERSION__` 一致）、`SCRY_DAEMON_PACKAGED=0`、`SCRY_DAEMON_STARTED_BY=scry-dev:<id>`。
- 若设 `SCRY_DAEMON_LAUNCHED_BY`，只使用合法值 `app` 或 `service`。
- `daemon start --supervised --provider smoke` 按 `src/daemon/supervisor.ts:138-144` 正确提供 `SCRY_TEST_APP=1` 与 `SCRY_DAEMON_SMOKE_PROVIDER=1` 以确保 fixture hop 透传。
- Linux 下 `daemon start` 与 `db`/`state`/`abi` 命令**不检查** `DISPLAY`/`WAYLAND_DISPLAY`。
- **就绪证明**（不是看到 socket 文件就返回）：必须依次验证 `local.sock` 与 `enroll.sock` 监听 → 核验 `daemon.lock` 持有者身份 → 完成 `enroll.sock` 入网（重启复用已存凭据，见 `src/main/daemon-client.ts:244-253`）→ 经 mTLS 发 `daemonInfo` 核对 `protocol`、`version`、`build` 一致。

#### B. 防互污染的模式环境构造与实测核验
启动任何实例前，先从**显式清洗后的基准环境**重新构造，显式 `delete` 以下可能从父进程/嵌套 Agent/测试壳继承的变量：
- `ELECTRON_RUN_AS_NODE`、`ELECTRON_RENDERER_URL`
- `SCRY_HOST_CHILD`、`SCRY_MANAGED_RUN_ID`
- `SCRY_DAEMON_STATE_DIR`、`SCRY_DAEMON_USER_DATA_DIR`、`SCRY_DAEMON_STARTED_BY`、`SCRY_DAEMON_LAUNCHED_BY`、`SCRY_DAEMON_SMOKE_PROVIDER`、`SCRY_DAEMON_APP_PATH`、`SCRY_DAEMON_RESOURCES_PATH`、`SCRY_DAEMON_APP_VERSION`、`SCRY_DAEMON_PACKAGED`
- `SCRY_ELECTRON_SMOKE_PROVIDER`、`SCRY_ELECTRON_SMOKE_CONVERSATIONS`、`SCRY_ELECTRON_SMOKE_SIDE_CHAT`、`SCRY_ELECTRON_SMOKE_INPUTS`、`SCRY_ELECTRON_SMOKE_CALLS`、`SCRY_ELECTRON_SMOKE_IDENTITY`、`SCRY_ELECTRON_SMOKE_READER`、`SCRY_ELECTRON_SMOKE_READS`
- `SCRY_DISABLED_PROVIDERS`、`CLAUDECODE`、`AI_AGENT`、`CLAUDE_EFFORT`、`CLAUDE_CODE_*`

模式映射严格对齐源码（`src/main/bootstrap/provider-runtime.ts:57-75`、`src/main/providers/smoke.ts:38-57,204-208`）：

| `--provider` | 行为与参数 | 实际模式核验 |
| --- | --- | --- |
| `real`（`app start` 默认） | 不注入任何 smoke 标志；支持 `--only <list>` / `--disable <list>` 生成 `SCRY_DISABLED_PROVIDERS`；默认 `--home real` 直接复用本机已登录 Provider | 启动后调用 `providerDescriptors()`，核验目标 Provider 的 `transport` **不是** smoke fixture；若误落入 smoke 则直接报错退出 |
| `smoke`（`verify run` 默认） | 设 `SCRY_DAEMON_SMOKE_PROVIDER=1`、`SCRY_ELECTRON_SMOKE_PROVIDER=1`；支持 `--smoke-set default\|conversations\|side-chat`（默认 `side-chat`，精确映射源码三套固定集合：`[codex]` / `[codex,claude,pi]` / `[claude,codex,qoder,opencode,pi]`）；自动在实例目录分配 `SCRY_ELECTRON_SMOKE_INPUTS` 与 `SCRY_ELECTRON_SMOKE_CALLS` 使 **steer 与调用计数记录开箱可用** | 核验返回的 descriptor 确实带 smoke fixture 标识 |
| `none` | 设 `SCRY_DISABLED_PROVIDERS=claude,codex,qoder,opencode,pi,antigravity`；诚实声明语义为**禁用所有 Provider 执行与能力**（按 `src/main/bootstrap/startup-channels.ts:57-66`，CLI 版本探测仍可能触发，不伪称零 CLI 探测） | 核验 `runControls` 返回 `unsupported` |

启动结果中始终如实返回：
```json
{
  "requestedMode": "real",
  "effectiveMode": "real",
  "providers": [{ "id": "codex", "transport": "codex_cli", "fixture": false }],
  "deviations": ["plaintext_daemon_credential", "preseeded_projects_json"]
}
```

### 4.3 真实 Provider 能力矩阵与隔离诚实声明（解决 P0-7、P1-1）

明确拆清两种场景，不在文档里制造无法兑现的隔离承诺：
- **开发者/Agent 主动调试（`app start` / `daemon start`）**：默认 `--provider real --home real`，开箱直连本机已登录 Provider；Scry 自身的 `userData`、`scry.db`、`orchestration.db`、`conversations/`、LaunchAgent 测试标签均在 `/tmp/scry-dev-*` 内隔离，但外部 Provider CLI（如 Codex/Pi）可能向真实 `$HOME` 写原生 transcript 或读取 Keychain。
- **自动化验收（`verify run`）**：默认 `--provider smoke --home empty` 与临时工作区，严格满足 `verify-scry` 隔离边界；需要真实 Provider 验收时由调用方显式授权。

针对 `--home staged`，**不再假设所有 Provider 统一复制 `auth.json`**，而是按源码真实认证结构定义逐 Provider 能力表（`scry-dev chat providers <id>` / `doctor` 可查）：

| Provider | 源码依据 | `--home staged` 支持策略 |
| --- | --- | --- |
| `codex` | `codex-client-pool.ts:147-160`、`codex-isolated-home.ts:13-22` | 支持：复制 `~/.codex/auth.json`（及可选 `config.toml`）到临时 HOME，sessions 独立落临时目录，清理时一并删除绝不回写 |
| `claude` | `continuation-identity.ts:227-250` | 显式 API Key 环境变量（`ANTHROPIC_API_KEY`）支持；OAuth/Keychain 态在 `--home staged` 报 `staged_home_unsupported_for_keychain`，引导使用 `--home real` |
| `qoder` | `host-continuation-identity.ts:198-225` | 按需复制认证配置并声明其配置根兼存原生记录的限制，否则引导 `--home real` |
| `opencode` | `host-continuation-identity.ts:248-278`、`opencode-server.ts:311-324` | 复制 XDG auth 文件到临时 `XDG_DATA_HOME`，子进程已自带隔离状态目录 |
| `pi` | `pi-runtime.ts:263-287` | 通过 `PI_CODING_AGENT_DIR` 指向临时目录并显式复制 `auth.json`/`settings.json`/`models.json`（如存在） |
| `antigravity` | `host-continuation-identity.ts:289-305` | 依赖宿主 Keychain/登录态，`--home staged` 如实报 `unsupported`，使用 `--home real` |

同步补充两项隔离纪律：
- `isolation` 字段按 canonical 路径动态计算（绝不硬编码 `"workspace": "isolated"`），并针对「临时 HOME 下是否需要 `workspace` 位于临时 HOME 内」与 `scripts/b4v/isolation.mjs` 对齐（`--home empty/staged` 且未指定外部 `--workspace` 时，默认在 `<tempHome>/workspace` 创建工作区，天然通过 `b4v` 静态隔离断言）。
- 同步在 `.agents/skills/verify-scry/SKILL.md` 与 `docs/agent/acceptance-and-handoff.md` 明确区分：**自动化无授权验收**不复制真实 HOME 凭据；**用户授权的真实 Provider 调试/验收**可使用 `scry-dev --provider real`（`--home real` 或 `--home staged`），`--keep-data` 默认清理临时 HOME 中的认证副本，默认快照与 `dump` 自动脱敏排除凭据文件。

### 4.4 跨 worktree 实例登记、状态机与轻量 Observer（解决 P0-8、P0-13）

#### A. 物理目录与跨 worktree 隔离
- 实例物理根目录一律由 `realpathSync(mkdtempSync('/tmp/scry-dev-'))` 原子生成（例如 `/tmp/scry-dev-k9x2ab`，其下 `ud/daemon/local.sock` 仅 39 字节，`enroll.sock` 40 字节，在启动前按 canonical 字节数校验 `< 100` 字节）。
- `--name <alias>` 仅作为 `<repoHash8>` 登记表内的别名，**不参与物理目录命名**，彻底消灭多 worktree 同名冲突。
- 登记表路径：`/tmp/scry-dev-reg/<repoHash8>/<id>.json`（0600，原子 rename），带实例级互斥锁（`start/restart/crash/stop/destroy` 串行；`status/logs/inspect/ui/db query` 可并发）和单调递增 `generation`（旧命令携带过期 generation 自动拒绝，不误操作重启后的新实例）。
- 登记完整进程身份：`app`、`supervisor`、`daemon`、`observer` 各自记录 `{ pid, identityKey, command }`。

#### B. 显式实例状态机（彻底拆开 `crash` 与 `stop`）
```text
starting ──▶ ready ──┬── app crash --target app      ──▶ app-crashed ──▶ (restart) ──▶ ready
                     ├── app crash --target renderer ──▶ renderer-crashed ──▶ (reload/reattach) ──▶ ready
                     ├── app crash --target daemon   ──▶ daemon-recovering ──▶ ready
                     └── app stop                    ──▶ stopped (--keep-data 可继续 state/db/restart) ──▶ destroyed
```
- `app crash` **绝不**顺带执行 `stopFixtureDaemon()` 或删目录：崩溃后立刻返回崩溃证据与剩余存活进程状态，保留完整恢复现场供 Agent 验证恢复行为。
- `app stop --keep-data` 将状态记为 `stopped`（进程清零、数据保留），允许继续 `state`/`db`/`evidence`/`restart`，也允许最后 `app rm <id>` 清理；`doctor --fix` 绝不误删 `stopped` 实例。

#### C. 实例级轻量 Observer（解决短命 CDP 丢 console/异常问题）
- `app start` 在 Electron CDP 就绪后，拉起一个极轻量的独立 Node 子进程 `scripts/dev-cli/observer.mjs`（同样登记完整 `identityKey`，随 `app stop` 清理）：
  - 持续连接该实例 CDP，订阅 `Runtime.consoleAPICalled`、`Runtime.exceptionThrown`、`Log.entryAdded` 与页面生命周期事件；
  - 写有界轮转 JSONL 到 `<root>/obs/{console,exceptions,lifecycle}.jsonl`（每条带 `ts`、`generation`、`pageUrl`、`seq`）；
  - renderer `reload` 或 `crash` 断线后自动轮询重连新 target，并在 `lifecycle.jsonl` 显式写入 `gap`（断线起止时间），**观测中断诚实可见**；
  - `scry-dev ui console <id>` 直接读 `obs/console.jsonl` 与 `obs/exceptions.jsonl`，跨命令、跨 reload 零丢失！
  - 可选 `--no-observer` 关闭（此时 `ui console` 显式标注 `coverage: "current_connection_only"`）。

### 4.5 Daemon 协议与 Conversation 完整合同（解决 P0-10、P0-11、P0-12、P1-2、P1-4）

#### A. `daemon call` 与 `daemon subscribe` 对齐真实 Wire 合同
- `daemon call <id> <op> [payloadJson]`：
  - 正确示例：`./bin/scry-dev daemon call d1 conversation '{"method":"list","args":["/tmp/scry-dev-xxx/ws"]}'`（满足 `src/main/bootstrap/conversation.ts:186-205` 对 `cwd` 的校验）；
  - 显式支持 `absent`（缺省键不序列化，区分缺失与 `null`）；
  - 复用 `cli-cred.json` 中已入网的 mTLS 凭据（daemon 重启优先复用现有证书，仅在无效时重新入网），不误把“唯一 active local grant”写成“只允许单条 TCP/UDS 连接”。
- `daemon subscribe <id>`：
  - 不直接复用一次性关闭连接的 `scripts/daemon-fixture.mjs` `frame()`，而是实现真正的持久/长轮询客户端（正确处理 UTF-8 分块、snapshot reset、重连、Ctrl+C 优雅退出）；
  - 对齐 `src/main/remote/subscribe-frame.ts:18-89` 与 `src/shared/orchestration-subscribe.ts:191-215`：支持完整不透明游标 `--cursor <base64urlJson(hostId,logId,seq)>`、`--views activeRuns,catalog,...`、`--session <sessionKey>`、`--wait-ms <ms>`、`--follow`。

#### B. `chat` 严格区分「受理 / 送达 / 轮次结算 / 归档」四层状态
对齐 `src/shared/conversation-api.ts`、`src/shared/conversation.ts`、`src/main/conversation-send.ts`、`src/renderer/conversation-handoff.ts`：

```text
1. create/read conversation（确定有效 cwd + providerId + agentProfileId）
2. preview（拿到 expectedRevision、expectedContinuationKey、missingItems；
           若 continuation.kind === 'blocked' 直接返回阻断原因，绝不硬发）
3. 落盘发送意图（固定 commandId，存入实例目录 send-intents/<commandId>.json）
4. send（提交 ConversationSendRequest；若响应丢失，必须先按原 commandId 回查，
         禁止生成新 commandId 重发真实请求！）
5. 跟踪 runId：
   - --no-wait：立刻返回 { conversationId, commandId, runId, sendStatus, deliveryStatus }
   - --wait（或跨进程 chat wait <id> <runId>）：
     * 持续等待轮次进入真正终态：completed | failed | cancelled | interrupted
     * 绝不把 delivery.status === 'accepted' 当作轮次完成！
     * 遇到 pending question / 审批阻塞时，立即返回可操作状态 { status: "awaiting_input", questions: [...] }（可用 --auto-fail-on-question 或继续用 chat answer 恢复），不傻等超时！
     * 超时返回退出码 8，不隐式取消正在运行的 Provider，返回 runId 供继续 chat wait！
6. 结算后回读：通过 conversation.read + 归档/证据通道回读正文（兼容 history 缺失与 unavailableReason，按 conversation-history-text.ts 语义合并，不重复拼接）。
```

完整 `chat` 子命令集：
- `chat providers <id>` / `chat controls <id> --provider <p> [--profile <id>] [--cwd <dir>]`（调 `runControls(context)` 获取真实可选模型与权限档位）
- `chat new <id> [--workspace <dir>] [--provider <p>]`
- `chat list <id> [--workspace <dir>]` / `chat read <id> <convId> [--with-items]`
- `chat send <id> <prompt> [--conv <cid>] [--provider <p>] [--profile <id>] [--model <m>] [--effort <e>] [--permission <mode>] [--attach <path>...] [--via ui|rpc] [--no-wait | --wait] [--stream] [--timeout <ms>]`
- `chat wait <id> <runId> [--timeout <ms>] [--stream]` / `chat status <id> <runId>`
- `chat questions <id> [--run <runId>]` / `chat answer <id> <questionId> --answer <json|text>`
- `chat queue <id> <convId>`（查看/管理宿主队列）
- `chat steer <id> <convId> <prompt>`（解析当前 live run，保留 `messageId` 与 session 身份，区分 `accepted` / `not_sent` / `unknown` / `restarted`）
- `chat stop <id> <runId>`
- `chat fork <id> <convId> --from-run <runId>`
- `chat rewind <id> <convId> <ordinal>`（先校验 Provider 是否支持原生 rewind，如当前 `src/shared/provider.ts:18-25` 仅 Codex 声明支持，解析权威 `runId` 并返回受影响轮次范围）
- `chat delete <id> <convId>`（严格先走 `previewDeletion` 获取有效 `fingerprint` 再执行删除）

#### C. 流式监听不抢占 UI 订阅（解决 P0-12）
遵守 `src/main/run-trace-router.ts:14,63-80`（`MAX_SCOPED_RUN_STREAMS = 2`，同 `runId` 不同 `subscriptionId` 被拒绝）：
- 当完整 App 运行且 UI 已订阅目标 `runId` 时，`chat --stream` / `watch` 只观察只读事件流或 daemon `subscribe`，**不另起冲突的 scoped subscription，不接管 UI 的 ACK 与关闭**；
- 仅当 CLI 独立发起无 UI 订阅（或独立 daemon 模式）时，才由 CLI 自己持有订阅并负责 ACK、resync 和释放。

### 4.6 UI 驱动两层设计与故障注入生命周期（解决 P1-3、P1-7）

- **基础 CDP 动作**（复用 `scripts/app-driving.mjs` + `scripts/native-ui-pointer.mjs` Shadow DOM 命中）：
  - `ui click`（两帧 rect 稳定 + `elementFromPoint`/Shadow 穿透命中 + 真鼠标 press/release）、`ui dblclick`、`ui hover`、`ui type`、`ui key`（按 macOS/Linux 区分 Meta/Ctrl 修饰键与 `commands: ['paste']`）、`ui resize`、`ui reload`（校对 `performance.timeOrigin`，若从快捷键降级到 `Page.reload` 明确写入 `deviations`）、`ui wait`、`ui screenshot`、`ui snapshot`、`ui console`、`ui eval`、`ui rpc`。
- **语义 UI 动作**（减少 `--via ui` 脆性，每步返回命中目标、实际动作、预期状态与失败位置，失败**绝不**静默回退 RPC）：
  - `ui select-project <id> <cwd>`、`ui new-chat <id>`、`ui select-provider <id> <provider> [--profile <id>]`（Pi 必须匹配精确 profile 而非仅看文字）、`ui select-model <id> <model>`、`ui send <id> <prompt>`、`ui answer <id> <choice>`。
- **故障注入生命周期（`fault`）**（对齐 `scripts/smoke-app-entries.mjs:9-25,95-208`）：
  - `app start --fault-harness` 使用带正确 `package.json` 版本号的临时引导入口包装生产 main（不修改生产源码）；
  - `scry-dev fault arm <id> <fork-lost | send-lost | late-history | ipc-count> [--phase before-commit|after-commit] [--conv <cid>] [--prompt <text>]`
  - `scry-dev fault status <id>`（返回 `armed`、`triggered`、`triggerCount`、`observedRunId`、`released` 与 IPC 计数）
  - `scry-dev fault release <id> late-history`
  - `scry-dev fault clear <id>`

### 4.7 数据库（`node:sqlite`）、状态与高价值证据聚合（解决 P0-9、P1-5、P1-6、P2-4）

#### A. `node:sqlite` 数据合同与 `orchestration.db` 独占锁协调
实测 Node 22.23.1 内置 `node:sqlite`（SQLite 3.51.3）无原生 ABI 冲突，但需补齐以下数据合同：
- 开启安全整数处理：安全范围内返回 JSON number，超出 `Number.MAX_SAFE_INTEGER` 的 64 位整数以无损结构或字符串表示（不抛 `ERR_OUT_OF_RANGE`，不对 `BigInt` 直接 `JSON.stringify` 崩掉）；
- `Uint8Array`（BLOB）序列化为 `{ "$type": "blob", "bytes": N, "base64": "..." }`（受输出字节上限约束）；
- 保留原始 SQLite 错误消息与数字错误码；
- `db query` 使用 `{ readOnly: true }` 且先 `existsSync` 检查（绝不因查询不存在路径而创建空 DB）；
- `db exec` 支持事务包装、`--param` 参数绑定、`--file <sql>` 与 stdin `-`；
- `--limit` 同时限制最大行数与最大输出字节；新增 `db schema`、`db explain`、`db integrity`。

**在线 vs 离线策略（尊重 `orchestration.db` 的 `locking_mode = EXCLUSIVE`，不改产品锁策略）**：

| 数据库 | daemon 运行中 | daemon 停止后 / `--offline` |
| --- | --- | --- |
| `<userData>/scry.db`（主库） | 允许 `db query` 与 `db exec`（写后在 `warnings` 注明 `db-connection.ts` 进程内缓存可能未刷新，必要时重启） | 完全读写 |
| `<userData>/orchestration/orchestration.db`（编排库） | **不承诺在线 SQL 可用**（独占锁）；在线查询自动引导或转发至 `evidence` / daemon `subscribe`；若显式加 `--offline`，CLI 自动检查 `activeRuns === 0` → 停空闲 daemon → 执行 SQL → 拉起复核（有活动 run 报错返回码 `5`） | 完全读写 |

#### B. 状态快照与高价值聚合命令
- `state inspect <id | --target-real>`、`state read/write/rm <id> <relPath>`（校验 `realpath` 位于隔离 `userDataDir` 内，防符号链接逃逸到真实目录，默认排除认证材料）；
- `state snapshot <id> [--consistent] --out <file>` & `state diff <before.json> <after.json>`：
  - 按数据源分别标注完整度（`{ source: "orchestration", status: "partial", reason: "exclusive_lock" }`）；`--consistent` 在空闲时短暂协调离线采集完整一致快照；
- **新增 6 条高价值 Agent 诊断入口**：
  1. `scry-dev inspect <id>`：一命令汇总构建 ID、App/daemon/observer 存活与身份、Provider 模式、活动 run、pending questions、最近错误与日志路径。
  2. `scry-dev evidence <id> <runId>`：一键串联 `conversation`、`turn`、`app_run_id → run_id` ledger 映射、`trace-archive` 正文、`scry.db`/`orchestration.db` 行、Provider session 记录与工作区文件变化，缺失项按证据合同显式标注。
  3. `scry-dev timeline <id> [--run <runId>]`：按时间戳合并 `obs/lifecycle.jsonl`、`obs/console.jsonl`、`daemon.log` 与故障注入回执。
  4. `scry-dev watch <id> [--run <runId>]`：持续 NDJSON 输出运行事件、提问、异常与状态跃迁。
  5. `scry-dev dump <id> --out <dir>`：导出脱敏后的完整复现包（配置摘要、日志、观测记录、证据 JSON，自动剔除认证密钥）。
  6. `scry-dev assert <id> <assertionSpec>`：把常见验收条件（如 `turn-settled`、`no-console-errors`、`db-row-exists`、`file-contains`）变成可复跑命令。

### 4.8 变更感知验证路由与 CI 门禁对齐（解决 P1-9、P1-10、P1-11、P1-12）

- **双入口严格一致**：
  - `./bin/scry-dev ... --json` 与 `npm run --silent devctl -- ... --json` 走同一主入口；文档中一律标明 npm 入口加 `--silent` 避免 npm 横幅污染 stdout JSON。
  - 启动第一行即从 `fileURLToPath(import.meta.url)` 的 `realpath` 推导 `repoRoot`，记录 `callerCwd` 解析用户的相对路径参数，再加载依赖仓库根的既有辅助脚本（如 `scripts/smoke-app-entries.mjs`）。
- **变更采集完整**：`verify plan --changed` 同时采集 `git diff`（已暂存 + 未暂存）、未跟踪文件（`git ls-files --others --exclude-standard`）、删除与重命名文件。
- **带执行条件的映射声明（`scripts/dev-cli/verify-map.json`）**：
  - 每项声明 `{ id, matchGlobs, argv, runtime: "node"|"electron", requiresBuild, requiresDisplay, requiresForeground, requiresProvider, mayConsumeQuota, featureDocs, evidence }`；
  - 优先复用已有 `package.json` 脚本名（避免重复维护第二套测试清单），`verify catalog` 直接动态读取 `package.json` + 扫描 `scripts/` 目录。
- **区分三层门禁输出**：`verify plan` 明确分开列出：
  1. `localChecks`（本地推荐跑的 L0/L1 命令）；
  2. `expectedCiJobs`（按 `.github/workflows/validation-changes.yml` 实际规则推算：`scripts/dev-cli/*.mjs`、`bin/scry-dev`、`package.json` 变更均触发 `required=true`、`desktop=true`、`node_performance=true`，从而触发 `node`/`unit`/`daemon-orchestration`/`packaged-linux`/`packaged-electron`）；
  3. `mergeRequiredChecks`（按 `.agents/AGENTS.md` 只需等待通过的 `node`、`unit`+`unit-coverage`、`daemon-orchestration`）。
- **文档与脚本防漂移测试**：
  - 扩展 `scripts/agent-instructions.test.ts`，把 `.agents/skills/verify-scry/SKILL.md` 纳入相对链接与锚点校验集合，并校验 `bin/scry-dev` 可执行、`package.json` 的 `devctl` 指向正确、两处 canonical 文档引用的 `scry-dev` 子命令均存在于 `commands.mjs` 的单一声明表中。
  - `doctor --fix` 默认只修复构建、隔离 Electron 运行时和死实例元数据；Git hooks 改为显式 `doctor --fix --hooks`，不隐式修改用户 Git 配置。

---

## 5. 统一协议、响应信封与退出码

- 单次命令 JSON 信封（`--json`）：
  ```json
  {
    "ok": true,
    "command": "chat send",
    "steps": [{ "action": "ui.send", "proofChannel": "ui-pointer" }],
    "data": { "conversationId": "...", "runId": "...", "outcome": "completed" },
    "meta": { "repoRoot": "...", "buildId": "...", "elapsedMs": 4120, "deviations": [], "warnings": [] }
  }
  ```
- 流式命令 NDJSON 帧（`--jsonl` / `--stream` / `watch` / `daemon subscribe`）：
  - 统一 `type`: `started` | `event` | `warning` | `result` | `error`；
  - 超时、构建失败、SIGINT/SIGTERM 均保证输出合法终端帧后退出，绝不留下半截 JSON。
- 退出码表：
  - `0` 成功
  - `1` 参数错误 / 业务或断言失败
  - `2` 目标实例不存在 / 进程已退出 / daemon 未运行
  - `3` 运行环境/构建/探针未就绪（且禁用自动修复）
  - `4` 触发硬护栏（尝试写 `--target-real`、路径/符号链接越界、实际 mode 与请求 mode 不符）
  - `5` 并发或状态冲突（例如活跃 run 阻止 `--offline` 写编排库或重建后重启 daemon）
  - `6` 等待人工/交互输入（如 `chat wait` 命中 pending question 且未自动回答）
  - `8` 超时或结果未决（`unknown`，不隐式取消后端运行）

---

## 6. 性能目标（不虚构已测数字）

以下为实现后需实测验证的目标，交付时附真实样本与波动范围（未测前不作为已达标结论）：
- 命中隔离运行时缓存后的 `app start`（不含真实模型首 token）：目标相比每次原地重编明显缩短，分别测量构建哈希检查、快照准备、Electron 启动、daemon 握手、observer 就绪 5 段耗时。
- 独立 `daemon start`：分别测量环境校验、socket 监听、mTLS 入网、`daemonInfo` 握手耗时。
- `doctor` 体检：按命令需要按需执行探针（纯 DB 查询不触发 Electron 探针，ABI 检查不要求图形界面）。

---

## 7. 对抗性验收矩阵（随一次性交付全部落实）

### 7.1 三层打包防线
1. **源码依赖图**：在 `scripts/app-import-boundary.mjs` 加入 `scripts/dev-cli` 禁止根，产品源码引用即挂。
2. **单测合成包**：单测构造含 `scripts/dev-cli` 或 `bin/scry-dev` 的合成清单，确认检查器报红（含负例）。
3. **真实产物**：在 `scripts/check-packaged-app.mjs`（macOS & Linux）与 `scripts/check-pacman-package.mjs`（Linux）明确校验 `app.asar`、`app.asar.unpacked`、`resources/bin/` 与 pacman 文件清单不含 `scry-dev`（`resources/bin/` 仅允许 `scry-host`）。

### 7.2 必跑对抗性验收场景

| # | 验收场景 | 通过标准 |
| --- | --- | --- |
| 1 | `require('better-sqlite3')` 成功但 Electron ABI 不匹配 | `doctor` 精准报 `abi_mismatch`，自动隔离修复后 `new Database(':memory:')` 探活通过 |
| 2 | `node-pty` binding 正常但 macOS `spawn-helper` 不可执行 | 探针报具体原因；修复权限后真实 `pty.spawn('/usr/bin/true')` 退出码 0 |
| 3 | Vitest 与测试 Electron App 并发运行 | 两者同时绿灯，共享 `<repo>/node_modules` 保持 Node ABI 未被破坏 |
| 4 | 两个 worktree 同时 `app start --name dev` | 物理目录、登记表、`cdpPort`、日志与清理完全独立，互不干扰 |
| 5 | 修改源码重建后对运行中实例执行 `app restart` | 空闲测试 daemon 自动同步重启且 `buildId` 一致；有活跃 run 时返回码 `5` 并列出 `runId` |
| 6 | 父进程带着 `SCRY_DAEMON_SMOKE_PROVIDER=1` 启动 `--provider real` | 环境变量被彻底清洗，实测 descriptor 为真实 transport；若误落 smoke 直接失败 |
| 7 | 独立 `daemon start`（`standalone` 与 `--supervised` 两种） | 均通过双 socket + mTLS + `daemonInfo` 验活，支持 `call`、`subscribe`、`restart` 与 0 残留清理 |
| 8 | 独立 daemon 重启后继续调用与订阅 | 优先复用已存 mTLS 凭据，正确处理 `subscribe` 快照重置与续订 |
| 9 | `fault arm send-lost --phase after-commit` + `chat send` | CLI 按原 `commandId` 恢复回执，Provider 调用记录证实只调用 1 次（无双发） |
| 10 | Provider 触发 pending question | `chat wait` 立刻返回退出码 `6` 与问题列表；`chat answer` 回答后顺利结算 |
| 11 | 轮次被受理（`accepted`）但执行最终失败（`failed`） | `chat send --wait` 返回失败而非成功，并完整输出失败原因与证据 |
| 12 | 大型流式回复 + renderer `reload` / `crash` | observer 断线重连并在 `lifecycle.jsonl` 记录中断区间；正文无重复拼接，缺失证据明确标注 |
| 13 | 活跃 daemon 下操作 `orchestration.db` | 在线 SQL 明确提示独占锁不误报空表；`--offline` 自动协调停服→读写→拉起回读 |
| 14 | `state snapshot`（操作前、操作后、重启后）+ `state diff` | 准确区分“真实无变化”与“因独占锁/未落盘而 `partial`/`unavailable`” |
| 15 | `app stop --keep-data` 后继续排查 | `state`/`db`/`evidence`/`restart`/`rm` 全通，`doctor --fix` 不误删 |
| 16 | 尝试对 `--target-real` 执行写/删/停操作 | 全部返回退出码 `4` 拒绝，真实生产 `userData` 零改动；只读 `inspect`/`db query` 正常 |
| 17 | `./bin/scry-dev` 与 `npm run --silent devctl --` 从仓库根及子目录执行同一命令 | JSON 输出、退出码、相对路径解析完全一致 |
| 18 | 真实 Provider 端到端闭环（获准后实测至少 1 个本机已登录 Provider） | `app start --provider real` → `chat send --wait` → `evidence <runId>` → `app restart` 回读，同时核对真实 transport、最终 `completed` outcome、归档正文、`app_run_id → run_id` ledger 映射，且生产 `userData` 零改动 |

---

## 8. 已知局限与刻意不做

- **不取代产品侧 CLI**：本方案不新增 `scry-ctl` 或 `local-cli.sock`，避免提前改动 daemon 对外安全边界。
- **不改产品数据库锁策略**：保留 `orchestration.db` 的 `locking_mode = EXCLUSIVE`，由开发 CLI 通过离线协调或 daemon API 访问。
- **诚实标注开发态偏差**：隔离测试实例使用 `SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`、预置 `projects.json`、默认 `--home real` 时外部 Provider CLI 可能写原生 session 到 `$HOME`，以上均在输出 `meta.deviations` / `isolation` 中如实声明，绝不冒充正式包钥匙串或全隔离验收。
