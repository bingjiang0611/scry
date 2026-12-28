# Scry

Scry 是一个本地优先的 AI coding agent 观测与治理桌面应用。它在应用内驱动本机 agent CLI，把终端里的执行过程呈现为可检查的对话、工具调用、文件足迹、会话纵览、用量与诊断信息。

> 当前状态：**MVP / WIP**。项目主要在 macOS 上开发和验证，暂不提供已签名、公证的安装包。Linux（Arch/Omarchy）的代码与打包路径已适配，Linux 桌面行为尚未在真实 Omarchy 机器上验收。

## 能做什么

- 在桌面界面中启动和停止 agent turn，流式查看模型输出与工具调用。
- 按工作目录管理新会话、历史会话和最近项目。
- 新建 Git 工作树时默认复用本机依赖，在「源代码管理」里保存、恢复快照或从快照开新分支。
- 在本机托管会话的右侧面板中打开 **＋ → Artifacts**，查看设计画板、交互网页、Markdown 和图片。
- 汇总 token、cost、duration、tool/MCP 调用与文件读写足迹。
- 提供对话、会话纵览、账单卫士、MCP 信任、跨会话分析和诊断视图。
- 通过 Provider adapter 接入 Claude、Codex、Qoder、OpenCode、Pi、Rotom 和 Antigravity。可用能力取决于本机安装与登录状态。
- 独立的 `scry-turn-recorder` CLI 已迁至独立仓库 [`bingjiang0611/scry-turn-recorder`](https://github.com/bingjiang0611/scry-turn-recorder)；它和 App 互不依赖。

## 在项目里安排工作

点项目名，回到这个项目的**主对话**。箭头只展开或收起会话列表，`+` 仍用来开普通会话。点已有会话可直接续聊。主对话和普通会话分别保存草稿，打开项目不会启动模型。

在主对话里可以说「请分别排查 iOS 滚动、定时任务和 Rotom 的问题。能独立验证的分开做，遇到需要我决定的事告诉我。」有会话工具权限的 Agent 可以直接回答快问，改代码等执行工作默认交给工作线程。任务列表优先显示需要处理的事项。点进去可查看执行对话、直接追问或处理提问。批准仍针对具体操作。

例如先说「把定时任务入口移到工作台」，再说「继续用刚才的线程，给入口加上图标」。主对话会优先考虑相关、已完成且仍可续接的线程。续派沿用上下文，单独回报本次结果。也可以明确要求新开线程。具体分派由 Agent 判断。

桌面端和配对的 iPhone 连接同一台执行机、打开同一个项目时，共用这段对话。执行机需要保持在线。当前 Claude 适配器不接入 Scry 会话工具。需要分派时，选择已配置且支持会话工具的 Agent，例如 Codex。旧主机不支持时，请先更新主机。

## 定时任务（Fleet）

桌面侧栏提供 Fleet 入口，可以创建和管理定时计划：选择一次、固定间隔或五字段 cron 触发，填写提示词、工作区、模型与 notify 策略，按计划手动运行、停止、查看历史，并在通知中心标记已读。计划会记录权限上限；暂停或删除计划不会停止已经启动的运行，删除后不能再启动新运行。创建和更新计划、计算下次运行时间与写入回执在同一个事务内完成，网络或进程中断后按 `clientRequestId` 重试不会重复创建或改写已经推进的计划。计划的 `strict` 开关决定运行认领模式：`strict:false` 使用 `available`（连通的成员确认即可，单机也能执行），`strict:true` 使用 `strict`（需要固定机器快照的过半确认，离线成员只减少票数、不降低门槛）；运行一旦开始派发，结果未知时保留 `unknown` 并先查历史或等待对账，不会自动重发。

多台 Mac 可在普通终端用 `scry-host fleet-id` / `fleet-pair` / `fleet-join` / `fleet-approve` / `fleet-status` / `fleet-forget` 互相配对（需开启 remote host 与 `SCRY_EXPERIMENTAL_HOST_CLI=1`）；未配对时单机仍可运行定时计划，关闭 remote 时不会主动建立网络连接。命令和限制见 [docs/agent/fleet-peer-pairing.md](docs/agent/fleet-peer-pairing.md)。

普通用户从桌面侧栏的 Fleet 入口操作即可，不需要终端或 MCP。内置 `scry_mcp` 的 Fleet 工具面向 Agent，提供 `scry_schedule_*`、`scry_machine_*`、`scry_session_create` 和 `scry_schedule_notify`；示例：`scry_schedule_create({"clientRequestId":"nightly-1","draft":{...}})`、`scry_schedule_list({"limit":20})`、`scry_schedule_history({"scheduleId":"..."})`、`scry_machine_select({"placement":{"mode":"auto"}})`、`scry_schedule_notify({"summary":"..."})`。参数与错误码以 `scry_mcp` 工具 schema 为准。

当前集成状态：桌面界面、daemon 的存储/调度/服务层、真实 host 运行时接线、内置 MCP 的 Fleet 工具、多机同步与 `fleetPeer` 传输、iOS 端 SwiftUI 代码和推送服务端代码已合入。当前验收只覆盖隔离环境：`node scripts/fleet-schedule-smoke.mjs`（Node 22）驱动桌面 Fleet 入口验证未来计划的创建、暂停、编辑、恢复、重启回读和删除，全程不触发执行；`src/daemon/host-process-fleet-real.test.ts`（Node 24）经真实 daemon host、orchestrator 与 smoke Provider 验证到点 dispatch、Provider 失败记为失败、重启不重复投递，并核对 `session.read` 能读回用户提示与精确助手正文（不含工具结果/凭据）且重启后仍可读；`src/daemon/host-process-fleet-mcp.test.ts` 另验证计划运行经内置 `scry_mcp` 成功发送 `scry_schedule_notify`，普通会话、非 `agent` 策略和停止后的凭据均被拒绝。当前仍不宣称真实机器、真实 Provider、真实用户环境 App 交互或 APNs 真机推送已端到端验收；iOS 推送配置说明见 [docs/agent/fleet-push.md](docs/agent/fleet-push.md)。

## 新建工作树和恢复改动

新会话选好项目后，在输入框下方选择新建工作树，再发送第一条消息。Scry 默认在检出后、启动 Agent 前准备依赖。无需安装 Clove、执行预热命令或更换包管理器。

- 首次使用时，Scry 会检查项目根目录里已经安装的 npm、pnpm 或 Composer 依赖。支持 npm 的 packages 锁文件、pnpm 9 格式的独立安装目录和 Composer 2 的标准 vendor 目录。清单、锁文件和安装记录匹配，且目标目录被 Git 忽略时，才会复制到新工作树并建立本机缓存。大项目首次复制需要时间，可以在进度卡上取消。
- 之后优先使用该项目匹配的缓存。清单或锁文件变化后重新检查。每个项目保留最近一份缓存，创建工作树时清理超过 30 天未用的缓存，并按最近使用顺序保留最多 10 个项目、合计 4 GiB。修改副本不会改动原项目或缓存。
- npm 和 pnpm 的命令入口需要与包声明匹配。Scry 还会检查包声明的 `main`、`module` 与 `exports` 明确列出的文件是否存在，不执行包代码，也不推断条件导出、通配符和自定义加载器。pnpm 生成的标准启动脚本若写入了原项目的依赖搜索路径，Scry 只在副本中将它改成相对路径，避免新工作树读取原项目里的依赖。
- 对 Composer，Scry 会检查项目根目录的 `files` 和 `psr-4` 自动加载映射及启动文件。自定义根类映射、生成结果过期或无法静态核对的布局会跳过复用。
- 缺少依赖或不支持项目布局时仍可使用新工作树，按项目原有方式安装即可。Scry 不下载依赖、不执行安装脚本，也不改动已有工作树里的依赖。多种锁文件、工作区布局、指向目录外的链接或硬链接、超过 2 GiB 或 15 万项的依赖目录会跳过。复用的是本机安装结果，切换 Node 版本后可能需要重建原生模块。

在本机会话右侧打开「＋ → 源代码管理 → 工作树」。这里可以查看创建时的复用结果、按项目关闭复用或清除缓存。清除缓存会保留各工作树和快照。

「保存快照」保存暂存区、未暂存改动和未被 Git 忽略的新文件。恢复前会自动备份当前改动，保留快照之外后来新增的文件。恢复要求分支和提交均未变化。也可以选「新建工作树」，从快照所在提交开独立分支，保留当前会话。快照只存于本机，不创建提交、不推送。

每份快照用一个本地 Git 引用（`refs/scry/snapshots/` 下）保留已有的基准提交，避免切换分支或改写历史后被 Git 回收。删除快照时一并释放。引用不含未提交的文件内容。手动镜像推送整个仓库时，这些引用也会被推送。

还原期间若编辑器仍在写旧文件，自动备份会额外保留被换下的原文件，直到删除该备份。可在应用数据目录的 `worktree-snapshots/<工作树标识>/<自动备份标识>/original-N` 找回后续写入，N 对应同目录 `manifest.json` 中 `data.changes` 从 0 开始的序号。还原自动备份仍使用备份时的内容。待替换文件和备份不在同一文件系统时，请从快照新建工作树。

每棵工作树最多保存 30 份快照，含自动备份。容量满时先删除不再需要的快照。一次最多 256 个变更路径、单个文件版本 8 MiB、总计 32 MiB。遇到链接、Git 规则变更或已知敏感文件名会拒绝保存。文件名检查无法识别正文里的所有秘密。

还原时若需要从提交重建文件，且可能涉及 CRLF 换行转换，Scry 会在写入前停止并提示原因。存在 Git 替换引用时，暂不支持保存、恢复和从快照创建分支。单份快照清单损坏时，该条目会标为无法读取，其他快照仍可使用。

如果准备过程被中断，Scry 会先核对目标。取消时如果工作树已经有改动，会保留文件。遇到未确认的记录，请在「源代码管理 → 操作记录」核查现场，再重新选择工作区。

## 编辑和预览会话作品

在本机托管会话中打开右侧工作区，点「＋」选择 Artifacts。点「新建作品」选择设计稿、文档或幻灯片，输入名称后点「创建并打开」。双击画板或幻灯片上的文字即可编辑。需要更大空间时可以最大化右侧工作区。编辑器会自动保存，稍后可从「可编辑作品」中重新打开。

这些作品使用随应用打包的 Open Artifacts 编辑器。首次创建或打开时，Scry 会启动独立的本机服务。作品文件保存在 Scry 用户数据目录的 `open-artifacts/projects/<会话 ID>/` 下，删除会话会同步删除该目录。编辑器不会把修改发送给 Agent。现有 HTML、Markdown、图片和设计稿快照仍使用原来的预览方式。

### 添加项目文件或由 Agent 发布快照

打开 Artifacts 后点「添加项目文件」，也可以在「文件」面板里选择「添加到 Artifacts」。同一标题和类型的作品再次发布时会新增版本。版本是本机快照，编辑源文件后需重新发布。删除会话时一起删除快照，保留工作区原件。

支持内置 `scry_mcp` 的 Agent 可以调用 `scry_artifact_publish`。例如，让 Agent 把原型保存为自包含的 `prototype.html`，再用以下参数发布桌面和手机画板。

```json
{
  "kind": "design",
  "title": "首页改版",
  "frames": [
    { "title": "桌面", "path": "prototype.html", "width": 1280, "height": 840 },
    { "title": "手机", "path": "prototype.html", "width": 390, "height": 844 }
  ]
}
```

单个文件用 `kind`（`html`、`markdown` 或 `image`）、`title` 和 `path` 发布。更新时可带上返回的 `artifactId`。路径相对于当前会话工作区，不接受隐藏路径或越界链接。设计稿最多 8 个画板，每个文件最多 8 MiB，每版合计最多 16 MiB。会话达到 256 个版本或 256 MiB 后停止接受新版本。

网页在独立的离线视图中运行，样式、脚本和图片需内嵌。选择「预览」可缩放、拖动和框选，选区会写入聊天草稿，确认后再发送。选择「交互」可直接操作网页。文档支持 Markdown，图片支持 PNG、JPEG、WebP 和 GIF。

## 安全与数据边界

> **重要：Scry 不是安全沙箱。** 各 Provider 默认使用自身的审批或 workspace sandbox；只有用户显式选择“完全访问”时，Claude 和 Qoder 才使用 `bypassPermissions` / `dangerously-skip-permissions`，其他 Provider 采用各自等价的完全访问模式。Agent 仍可能在获批或完全访问时读取、修改文件并执行命令，不保证被限制在所选工作目录内。只在你信任的代码库和可恢复环境中使用。

- **采集输出默认保留原文，不脱敏。** 工具入参/输出、对话、trace、用量原始 payload、远程输出及其归档可能包含密钥、令牌、Cookie 和私钥；本机备份、导出、已授权远程设备和 commit hook 也可能获得这些内容。分享或上传前请自行检查。
- Scry 的会话索引、观测数据和 turn-recorder 记录保存在本机；turn-recorder 默认只写工作区的 `.scry/`，不实现上传。历史已脱敏记录不恢复；诊断包、认证错误和凭据配置展示仍保留防泄露处理。终端输出默认原文录制到 App `userData/terminal-recordings/`；Shell 退出后可在当前标签页回放或删除录制；关闭标签页或重启 App 后，可从「终端录制历史」按当前工作区分页查找并只读打开。历史回放不会恢复旧 Shell 或执行命令。清屏、关闭标签页不会删除磁盘记录，暂不自动清理。录制失败会提示，磁盘未确认的尾部不会被标为完整。
- Scry 本身没有项目数据上传后端，但 Provider CLI/SDK 会连接各自服务；其数据处理遵循对应 Provider 的配置、许可证和服务条款。
- Bash、MCP 和第三方工具可能访问 Scry 无法完整统计的文件或网络资源，文件足迹不是安全沙箱或完整审计日志。
- 项目级 MCP、Hook、plugin 和 recorder commit callback 默认自动授权执行，不显示确认弹窗；Scry 仍在 Provider 启动边界重新校验配置、内容指纹与 executable SHA-256，并将 recorder 自动授权标为 `source=auto`。打开不可信仓库可能直接触发本机代码执行；该校验不承诺抵御已经能以同一 macOS 用户身份修改进程或文件的并发攻击者。
- 逐工具审批的覆盖范围取决于 Provider 与 transport；即使界面出现审批，也不能把 Scry 当作统一的权限隔离层。

## Provider 状态

| Provider | 接入方式 | 状态 |
| --- | --- | --- |
| Claude | Claude Agent SDK / 本机 Claude Code | 主要开发路径 |
| Codex | 本机 Codex app-server | 实验性 |
| Qoder | Qoder Agent SDK | 实验性 |
| OpenCode | OpenCode SDK / server | 实验性 |
| Pi | 本机 Pi JSONL RPC / 可配置 pi-agent Profile | 实验性；支持模型、Skill 与命令；Pi 未提供 MCP 状态 API，Scry 不探测 |

## 开发环境

前置要求：

- macOS（当前主要开发与验证平台）或 Linux（首批 Linux 目标是 Arch/Omarchy，尚未完成实机验收）
- Node.js 22.12 或更高版本（桌面 App 工具链；独立 recorder CLI 另支持 Node 20/22/24）
- 至少一个已安装并完成登录的受支持 agent CLI

```bash
nvm use 22
npm ci
npm run hooks:install

# 如果 Electron 二进制没有完整下载
node node_modules/electron/install.js

# better-sqlite3 需要针对当前 Electron ABI 重建时
./node_modules/.bin/electron-rebuild -f -w better-sqlite3

npm run dev
```

### 后台服务开发流程

打包版、开发构建（`npm run dev`）与 `SCRY_TEST_APP=1` 测试实例都运行在后台服务模式：Agent、会话台账、SQLite、终端、源代码管理与 recorder 只由本机 `daemon` 托管，App 主进程只负责窗口、界面与系统交互：

- **数据目录共享提醒**：开发构建（`npm run dev`）默认与日常安装的打包版 App **共用同一份 `userData` 数据目录**（macOS 为 `~/Library/Application Support/scry`，Linux 为 `~/.config/scry`）。若日常打包版 daemon 正在运行，开发构建不会自动替换它，而会弹出版本不一致确认框；如需与日常数据完全隔离，请在开发或验证时显式传入临时 `--user-data-dir`（例如 `/tmp/scry-dev-...`）。
- **改动 daemon 代码后**：重新构建或重启 `npm run dev` 时，开发构建仅在同时满足以下条件时才自动平滑重启后台服务（不弹阻塞确认框）：① 目标 daemon 明确报告为未打包构建（`isPackaged: false`）或其锁持有者命令属于当前检出的 `out/main/daemon.js`；② 发信号前立即复核 `activeRuns` 严格等于 `0`。只要目标是打包版、无法归属当前检出、存在活动 run 或无法确认空闲，均退回确认对话框。打包版自身始终弹窗确认，绝不静默替换。
- **手动控制**：可在「设置 → 后台服务」随时点击「重启后台服务」或「退出 Scry 与后台服务」。
- **测试实例隔离**：`SCRY_TEST_APP=1` 强制要求隔离的 `--user-data-dir`（不得等于默认的 `appData/<name>`，否则启动与 daemon 模式均 fail-closed 拒绝），使用独立的 `<userData>/daemon/*.sock`，默认禁用系统登录服务，不会连接或拉起日常 `com.scry.daemon`。
- **没有进程内模式**：S3 已删除 App 主进程内的运行时，`SCRY_HOST_DAEMON=0` 逃生开关随之移除；显式设置它只会在启动日志里留下一行“已忽略”的警告，App 仍连接后台服务。

**Linux 用户从这里开始：[安装与首次使用指南](docs/linux-getting-started.md)**（获取包/源码构建、安装启动、Provider 与项目选择、升级卸载、排错及目标机验收清单）。

Linux（Arch/Omarchy）构建需要同样的 Node.js 版本，另需 `base-devel`、`python`（node-pty、better-sqlite3 编译）与 `libarchive`（提供 pacman 构建/检查所需的 `bsdtar`；Ubuntu 包名为 `libarchive-tools`）：

```bash
npm ci
./node_modules/.bin/electron-builder install-app-deps
npm run build
SCRY_RELEASE_BUILD=1 node scripts/run-electron-builder.mjs
npm run check:packaged-app
npm run check:pacman-package
# 确认版本与架构后，手动安装本次检查过的 dist/*.pacman 包：
# sudo pacman -U <包路径>
```

当前 `pack:artifact` / `pack` 包含仍依赖 macOS 布局的远程宿主 smoke，Linux 请使用上述构建检查流程；GUI 与目标机验收见 [Linux 验证与交付](docs/agent/verification.md#linux-验证与交付)。

Linux 的分发包不关闭 Chromium sandbox，也不自动修改 Hyprland 配置。首次运行前请确认密钥环可用（远程连接凭据需要 GNOME Keyring / libsecret）；否则凭据保存会被拒绝而不是退回明文后端。

### Git 提交文件大小检查

`npm run hooks:install` 为当前仓库安装 pre-commit hook，不修改全局 Git 配置。每个新检出需执行一次；不会随 `npm ci` 自动安装。已有其他 hook 会通过符号链接保留；若已有 pre-commit，安装器拒绝覆盖，需先人工整合。

- 只检查新增、修改、复制或重命名文件的**完整暂存版本**，不读取工作区版本；删除项不检查。
- 超过 **20,000 字节**时提醒但不拦提交（2026-11-15 起），即按 `bytes / 4` 估算超过 5,000 tokens；这不是真实 tokenizer 计数。已有大文件修改后同样提醒。手动运行的检查仍以退出码 1 报告超限。
- 排除锁文件（`package-lock.json`、`npm-shrinkwrap.json`、`yarn.lock`、`pnpm-lock.yaml`、`Package.resolved`）、PNG/ICNS 资源、符号链接及子模块。生成代码仅排除 `experiments/remote-g0/generated/wire.mjs`、同目录 `wire.ts` 和 `experiments/remote-g0/swift/Sources/RemoteTransport/Wire.swift`。新增生成物类型需审查并更新脚本中的明确列表，不按作者身份猜测，也不豁免整个 `generated/` 目录。
- 提醒会列出文件、字节数和估算 tokens。按职责提取组件、领域逻辑或测试套件，更新引用并验证后重新暂存；不要为凑大小机械切片或增加空包装层。

可用 `npm run check:staged-file-size` 手动运行。hook 依赖 `PATH` 中的 Node.js；本地 Git hook 可被 `--no-verify` 跳过，不是安全边界或服务端门禁。安装时保留的其他 hook 列表不会自动发现上游新 hook；需要更新时，先恢复安装前的 `core.hooksPath`、删除 Git 目录内的 `scry-hooks`，再重新安装。

- **修改后验证**：修改代码后需要验证 App 行为时，应启动基于当前代码、使用独立 `userData` 和临时工作区的 test 实例进行验证，不要求用户重启当前 App，也不停止或干扰用户正在使用的实例。

常用检查：

```bash
npm run typecheck
npm test                 # Vitest 单测/合同测试 + workspace Hook shell 测试
npm run build
```

GitHub Actions 会在 Node 22 运行 App 的 typecheck、全量测试与构建，并在 macOS Node 22 打包后执行 packaged App 与 Electron security smoke。
Linux 打包门禁在 ubuntu 上验证产物布局、原生模块、宿主 CLI、locale 裁剪及 pacman 元数据/桌面入口；GUI smoke 与 Hyprland 行为不在该门禁覆盖范围内。

## 独立轮次记录 CLI

`scry-turn-recorder`（命令 `scry`）已独立到 [`bingjiang0611/scry-turn-recorder`](https://github.com/bingjiang0611/scry-turn-recorder) 维护与发布，本仓库不再包含其源码或打包流程。

对桌面 App 来说它是外部工具：App 不打包它、不读它的配置或 `.scry/` 数据、不为它设置环境变量，turn diff 里也把 `.scry/` 当普通文件（`scry init` 会把它写进 `.git/info/exclude`）。用不用、怎么用由用户决定。

安装、支持平台、升级和合同见 [`bingjiang0611/scry-turn-recorder`](https://github.com/bingjiang0611/scry-turn-recorder)。如需运行本仓库的离线并发实验脚本 `scripts/concurrent-performance.mjs`，请先安装 `scry-turn-recorder` 包（或在 `bingjiang0611/scry-turn-recorder` 仓库执行 `npm run build:cli`），再将环境变量 `SCRY_CLI_PATH` 指向对应的 `scry` 可执行文件（例如全局安装后的 `$(command -v scry)`、`node_modules/.bin/scry`，或源码构建产物 `packages/turn-recorder-cli/dist/cli/scry.js`）。

## 技术栈

Electron、electron-vite、React 18、TypeScript、SQLite，以及各 Provider 的本地 CLI/SDK。

```text
Renderer (React)     对话、分析、诊断与右侧会话纵览
       ↑ IPC
Preload              最小化暴露 window.scry API
       ↑ IPC
Main (Electron)      Provider adapters、会话、历史、账单、MCP、SQLite
       ↓
Local agent runtime  Claude / Codex / Qoder / OpenCode
```

## License

Scry 自有代码使用 [MIT License](./LICENSE)。第三方 SDK、CLI 与依赖仍受各自许可证或服务条款约束，见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
