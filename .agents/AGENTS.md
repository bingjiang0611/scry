# Scry

[链接](../docs/agent/instruction-loading.md)相对本文件 realpath 所在目录，命令从仓库根执行。先核对目标、授权、分支与改动。用户可覆盖一般流程；不静默放宽安全、证据或权限边界，禁止未授权的数据损失、外部写入或费用。

## 绝不妥协的事情

- 证据区分 `exact`、`estimated`、`inferred`、`partial`、`disabled`、`unavailable`。文件足迹只含可观测操作；缺证据不等于零。
- Scry 不提供安全沙箱。Provider 和获批工具以本机用户权限运行；打开不可信仓库可能执行其代码。同一 macOS 用户下的并发攻击者不在威胁模型内。`full_access` 不豁免仓库配置和可执行文件的信任与指纹校验。观测 hook 故障可放行，执行校验失败必须拒绝。
- Renderer 保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 和 CSP。只经 typed `window.scry` preload 调用经校验的 main handler；不开放任意命令、路径或 URL 的 IPC。

## 补充安全边界

- 保留启动环境清洗、资源白名单、sandbox preload CJS、原生模块解包、`check:app-boundary` 和 `check:packaged-app`。App 只带宿主 CLI `bin/scry-host`，外部记录器独立安装。
- 认证与同 Provider/Profile 操作互斥。只停止已登记且重验身份的进程，禁用模糊 `pkill`。自动化和破坏性测试隔离 workspace、userData，禁止写真实 `.scry`、transcript 或 DB。
- macOS、Linux 均保留 Chromium sandbox。禁止 `--no-sandbox`、默认关闭 GPU、改全局 Hyprland 配置或改用明文凭据后端。仅隔离测试按[验收指南](../docs/agent/acceptance-and-handoff.md)使用测试开关。

## 已确认的权限策略（改动须维护者同意）

- 项目 MCP、Codex Hook、OpenCode plugin 自动授权不弹窗，标 `source: auto` 而非用户批准。首次执行或指纹变化时重验规范工作目录、内容和可执行文件指纹。
- 已配对 owner 可经桌面专用接口浏览宿主用户可读、可遍历的任意目录（含用户目录外和符号链接目标）。浏览不授权；明确选择后宿主校验并持久化项目授权，发送时重验工作区授权、信任与指纹。
- 用户目录文件预览免逐目录确认。main 检查相对路径、文件类型及解析后的目录边界。点击越界链接只为该规范路径签发单文件内存只读引用。外部打开交系统默认应用，不按类型拦截，含可执行文件。

## 按任务加载

改代码先读[代码合同及相关小节](../docs/agent/change-checklists.md#代码合同)。[词汇表](../GLOSSARY.md)冲突先确认再同步。缺 `.claude/company-context.local.md` 用公开默认值。

| 改动 | 必读与验证 |
|---|---|
| 用户可见行为 | 按 [verify-scry](skills/verify-scry/SKILL.md) 查[功能地图](skills/verify-scry/references/features/README.md)，验证入口、副作用、重开回读并同步地图。手机只用 iCTRL 真机，编译、受控传输、真机与 APNs 分报。 |
| Trace、usage、投影 | [证据合同](../docs/agent/change-checklists.md#trace--usage--evidence-改动) |
| Provider、能力、恢复、运行控制 | [合同](../docs/agent/change-checklists.md#provider-或-run-control-改动)、[身份与权限](skills/verify-scry/references/features/providers-models-permissions.md) |
| daemon、编排、内置 MCP、会话间消息 | [架构](../docs/agent/architecture.md#daemon编排与内置-mcp)、[检查清单](../docs/agent/change-checklists.md#编排--daemon--内置-mcp-改动)。改通道跑 `node scripts/daemon-ipc-matrix.mjs`。 |
| IPC、工作区、终端 | [边界检查](../docs/agent/change-checklists.md#ipc--workspace--terminal-改动) |
| 界面与文案 | [设计系统](../DESIGN.md)、[组件规则](skills/scry-design-system/SKILL.md)、[体验词库](skills/software-craft-glossary/SKILL.md) |
| 性能与进程 | [性能闭环](../docs/performance-loop.md)、[性能技能](skills/scry-performance-climb/SKILL.md)、[生命周期](../docs/agent/memory-and-process-lifecycle.md) |

## 验证与交付

1. 先跑 `./bin/scry-dev doctor` 和 `./bin/scry-dev verify plan --changed`，按[验证分层与失败处理](../docs/agent/verification.md#任务收敛与验证成本)执行 `./bin/scry-dev verify run --changed`。自动化用隔离 CDP，结束按 PID 清理。默认不打包、不安装；macOS 见[本机安装](../docs/agent/verification.md#macos-本机安装)。
2. 按[贡献指南](../CONTRIBUTING.md)和 [PR 工作流](../docs/agent/pr-workflow.md)走任务分支，只提交本任务改动。不直推 `main`、不强推；冲突用 merge，不 rebase。串联 PR 核对目标和提交，合并后读回远端。[分诊](skills/contribution-triage/SKILL.md)按需。
3. 提交身份 `bingjiang0611 <307659028+bingjiang0611@users.noreply.github.com>`，临时检出用 `git -c` 指定作者与提交者，不改全局配置。首次或升级钩子跑 `npm run hooks:install`。禁止内部邮箱进入历史；已推送则停下报告，不自行改写。
4. 后台运行 `bash scripts/wait-ci.sh <run-id> [owner/repo]`，只等[必需检查](../docs/agent/validation-workflows.md#merge-required-checks)，不固定 sleep 轮询。执行方不自合并、不 approve；核验方通过后可 squash 合并（维护者 2026-12-14 授权）。发版和关闭他人 PR 仍需明确授权。

<!-- review-kit:pre-commit-self-review -->
## 提交前自审与 PR 审查跟进

改代码、提交、开 PR/MR 必须执行 [review-kit](skills/review-kit/SKILL.md)，不依赖自动触发，不额外授权。

- 本地验证通过后，提交前必须先用 review-kit 自审：运行 `review-kit auto --repo . --source agent` 至结束，修复 `important` 后重验重审。
- 非 Draft 新建、转 Ready 或推送新 SHA 后按技能等待当前提交的审查（旧版用 `wait-pr`），逐条核实、修复、回复标注。自审通过且跟进结束、确认超时或不适用前不得报完成。超时不算审过。
- 按技能汇报；各平台分列单测、实操与未验项。
<!-- /review-kit:pre-commit-self-review -->
