# AGENTS.md

项目规则只维护在 `.agents/AGENTS.md`。根 `AGENTS.md` 是发现用的符号链接。先解析 realpath，文档链接从正文所在目录解析，命令从仓库根执行。见[指令加载](../docs/agent/instruction-loading.md)。

先核对目标、授权、分支和已有改动。用户明确要求可覆盖一般流程与偏好。不得静默放宽安全、证据或权限边界，不得引入未授权的数据损失、外部写入或费用。

## 绝不妥协的事情

- **证据**　保留 `exact`、`estimated`、`inferred`、`partial`、`disabled`、`unavailable` 的区别。改 trace、usage 或投影前读[证据合同](../docs/agent/change-checklists.md#trace--usage--evidence-改动)。文件足迹只覆盖可观测的操作。
- **执行权限**　Scry 不提供安全沙箱。Provider 与获批工具以本机用户权限运行。即使用户明确授予 `full_access`，仍须独立校验仓库 MCP、Hook、plugin 和 executable 的信任与指纹。观测 hook 可在故障时放行，执行校验失败必须拒绝。
- **Renderer**　保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 和 CSP。只经 typed `window.scry` preload 调用经过校验的 main handler。禁止开放任意命令、路径或 URL 的 IPC。

## 已确认的权限策略（改动须维护者同意）

- 2026-09-21 起，项目 MCP、Codex Hook、OpenCode plugin 自动授权，不弹确认窗。首次执行或指纹变化时，重验规范工作目录、内容指纹及可执行文件指纹。失败必须拒绝。自动放行标 `source: auto`，不得显示成用户批准。
- 2026-10-15 起，已配对 owner 可经桌面端专用接口浏览宿主用户可读、可遍历的任意目录，含用户目录外和符号链接目标。浏览不授权。明确选择后由宿主校验并持久化项目授权，发送时重验工作区授权、信任与指纹。
- 用户目录文件预览免逐目录确认。main 检查相对路径及文件类型，确认解析后的路径仍在用户目录内。用户点击指向目录外的链接时，main 只为该规范路径签发单文件内存只读引用。外部打开交给系统默认应用，不按类型拦截，含可执行文件。
- 打开不可信仓库可能以本机用户权限执行其配置的代码。同一 macOS 用户下的并发攻击者不在威胁模型内。

## 补充安全边界

- 保留启动环境清洗、打包资源白名单、sandbox preload CJS 和原生模块解包。App 只带宿主 CLI `bin/scry-host`，外部记录器独立安装。保留 `check:app-boundary` 与 `check:packaged-app`。
- 认证与同 Provider/Profile 的操作互斥。只停止已登记且重验身份的进程，禁用模糊 `pkill`。自动化和破坏性测试用临时 workspace、userData，禁止写真实 `.scry` 记录、transcript 或 DB。
- macOS、Linux 均须保留 Chromium sandbox。不得传 `--no-sandbox`、默认关闭 GPU、修改全局 Hyprland 配置或改用明文凭据后端。各平台独立报告未验路径。

## 按任务加载

只读命中的条目。改代码前读[代码合同](../docs/agent/change-checklists.md#代码合同)及相关小节。改用户可见行为按 [verify-scry](skills/verify-scry/SKILL.md) 先读[功能地图](skills/verify-scry/references/features/README.md)，验证入口、副作用与重开结果，行为变化时同步更新地图。分开报告单测、实际操作和未验证项。

| 改动入口 | 优先核对 |
|---|---|
| [项目侧栏](skills/verify-scry/references/features/projects-and-sidebar.md)与[委派](skills/verify-scry/references/features/session-messaging.md) | 点项目名回固定主对话，箭头展开工作线程，`+` 新建普通会话。按执行机和规范目录找回主对话。协调说明仅用于已开启会话间消息、具备委派工具的主对话人工输入。查看任务不领取结果，也不授予审批或停止权。 |
| [定时任务与通知](skills/verify-scry/references/features/fleet-schedules.md) | 同一调用方以相同 `clientRequestId` 和参数重试应读回原回执。同号改参必须拒绝。新写入校验首选和备用模型权限。结果未知先查历史，停止以执行机确认的终态为准。 |
| [Provider 合同](../docs/agent/change-checklists.md#provider-或-run-control-改动)与[模型、权限、恢复](skills/verify-scry/references/features/providers-models-permissions.md) | 改 Provider、运行控制、能力或恢复前读合同。Rotom 是独立 Provider，默认 Profile 为 `rotom:default`，与 Pi 共用 `pi_rpc`。历史 `pi:rotom` 保持 Pi 身份，不能串用登录态、会话池或原生日志。 |
| iOS 与远端桌面的[配对](skills/verify-scry/references/features/remote-access.md)和[会话](skills/verify-scry/references/features/remote-sessions.md) | 验证断线重连、切换执行机、撤权和跨端续聊。编译、受控传输、真机操作和 APNs 分开报告。手机操作按[真机规则](../docs/agent/verification.md#测试维护纪律)用 iCTRL，不用模拟器代验。 |
| [工作树与依赖复用](skills/verify-scry/references/features/workspace-branches-worktrees.md) | 首次发送前核对绑定目录和依赖复用结果。取消时仅清理能证明归属且无用户改动的资源。 |
| daemon、编排、内置 MCP、会话间消息 | 读[架构](../docs/agent/architecture.md#daemon编排与内置-mcp)和[编排检查清单](../docs/agent/change-checklists.md#编排--daemon--内置-mcp-改动)。IPC、工作区和终端另查[边界检查](../docs/agent/change-checklists.md#ipc--workspace--terminal-改动)。改通道后跑 `node scripts/daemon-ipc-matrix.mjs`。 |
| 界面与文案 | [设计系统](../DESIGN.md)、[scry-design-system](skills/scry-design-system/SKILL.md)、[体验问题词库](skills/software-craft-glossary/SKILL.md) |
| 性能与进程 | [性能闭环](../docs/performance-loop.md)、[scry-performance-climb](skills/scry-performance-climb/SKILL.md)、[内存与进程生命周期](../docs/agent/memory-and-process-lifecycle.md) |

代码定位看[架构地图](../docs/agent/architecture.md#代码地图)。命名遵循[词汇表](../GLOSSARY.md)，有冲突先说明，确认后同步更新。私有内网资料见 `.claude/company-context.local.md`，缺失时用公开默认值。

## 工作流要点

1. **选验证范围**　先跑 `./bin/scry-dev doctor` 和 `./bin/scry-dev verify plan --changed`，按影响执行 `./bin/scry-dev verify run --changed`。L0 跑相关单测与类型检查。L1 跑一次适用门禁，全量交 CI。L2 对候选提交跑所需 CI 并核对产物。L3 按影响验证真实 Provider 或设备。见[验证与交付](../docs/agent/verification.md)。
2. **核对实际效果**　自动化验收按[协作与验收](../docs/agent/acceptance-and-handoff.md)用隔离实例、CDP 和测试专用 `SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`，结束按 PID 清理。默认不打包、不安装。macOS 构建、验包、首次启动排障和安装按[本机升级](../docs/agent/verification.md#macos-本机安装)与 `scry-macos-install` 执行。
3. **保留失败证据**　记录提交、环境、完整日志和退出码。超时先查负载，排除后只单独复测一次，仍失败就诊断。未分配执行机、零步骤取消与断言失败分开处理。
4. **交付**　任务分支走 PR，不直推 `main`、不强推。冲突用 merge，不 rebase。串联 PR 先核对实际目标分支与提交，合并后读回远端结果。执行方不自合并、不 approve。核验方通过后可 squash 合并（维护者 2026-12-14 授权）。发版和关闭他人 PR 仍需明确授权。

提交沿用 `bingjiang0611 <307659028+bingjiang0611@users.noreply.github.com>`，临时检出用 `git -c` 指定作者与提交者，不改全局配置。首次或升级钩子运行 `npm run hooks:install`。严禁内部邮箱进入历史，已推送则停下报告，不自行改写。

按[贡献指南](../CONTRIBUTING.md)和 [PR 工作流](../docs/agent/pr-workflow.md)交付，分诊用 [contribution-triage](skills/contribution-triage/SKILL.md)。合并前只等[必需检查](../docs/agent/validation-workflows.md#merge-required-checks)。用后台任务运行 `bash scripts/wait-ci.sh <run-id> [owner/repo]`，不固定 sleep 轮询。

<!-- review-kit:pre-commit-self-review -->
## 提交前自审与 PR 审查跟进

即使未触发 `review-kit` skill，每次改代码、提交与开 PR / MR 也必须直接按以下闭环执行：

1. **先按项目约定本地验证**：运行项目约定的本地验证（`review-kit verify` 或项目规范检查）（已在 `.review/workflow.json` 配置 3 项检查），失败先修；纯文档改动做 `git diff --check` 与引用核对（规则、工作流、Hook、Skill、CI 不按普通文档豁免）。
2. **完整跑完 `review-kit auto`**：按风险自动选型，必须等待执行结束，不得因等待久或工具默认超时提前终止（长耗时改用后台任务继续等待）；处理 `important` 后重跑验证与自审。自审通过前不得向用户汇报完成（提交前必须先用 review-kit 自审：运行 `review-kit auto --repo . --source agent`）。
3. **门禁通过后按仓库规范交付**：在任务分支仅提交本任务改动；已有开放 PR/MR 更新同分支；需要新 PR/MR 且原分支已合入基线时，从最新基线新建任务分支。不因本模板额外授予 push、开 PR/MR、评论、approve 或 merge 权限。
4. **跟进远端审查（如适用）**：非 Draft PR 新建、转 Ready 或推送新 SHA 后运行 `review-kit wait-change --repo .`（GitHub 兼容 `review-kit wait-pr`；本机无 `review-kit` 时按 `.agents/skills/review-kit/SKILL.md` 用 `gh` 兜底），最多等 15 分钟；Draft 阶段默认不审；超时如实汇报，不得当作审过。开 PR 或往 PR 推送新提交后，按 review-kit 的“跟进 PR 审查”一步等 review-kit 的审查评论，处理每条发现并在 PR 回复标注。
5. **逐条核实修复、回填标注（最多 3 轮）**：成立的修复并重验、重审后推到同分支，不成立的写清代码依据；回复 `<!-- review-kit:labels commit=<完整SHA> -->` 标注每条去向（`fixed` / `wrong` / `intentional` / `harmless` / `harmful`，除 `fixed` 外必须写理由）；最多循环 3 轮，第 3 轮后仍有 `important` 停下汇报。远端审查跟进结束（或确认超时、或不适用）前不得宣称完成。

**最终汇报**：简述本地验证与自审结论、关键依据、PR/MR 链接（如有）、回填结论（如有）与未验证项/阻碍。
<!-- /review-kit:pre-commit-self-review -->
