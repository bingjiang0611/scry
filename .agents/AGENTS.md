# AGENTS.md

本文件是唯一项目规则正文；根 `AGENTS.md` 仅为自动发现的符号链接。相对引用以本文件 canonical realpath 的父目录为基准；代码与命令路径相对仓库根。
入口与加载规则见 [指令加载](../docs/agent/instruction-loading.md)；产品定位与代码地图见 [architecture.md](../docs/agent/architecture.md)。

Scry **不是安全沙箱**：它做授权、指纹校验、观测与治理，但 Provider 与获批工具最终以本机用户权限运行，文件足迹也不是完整审计日志。
用户的明确要求可覆盖一般流程与偏好，但不能静默弱化下面的安全/证据红线、已确认权限策略，或在未获授权时引入数据损失、外部写入或费用。

## 绝不妥协的事情

- **证据不能说谎**：`exact` / `estimated` / `inferred` / `partial` / `disabled` / `unavailable` 是产品语义，不是样式差异。改 trace、usage 或证据投影前加载 [证据合同](../docs/agent/change-checklists.md#trace--usage--evidence-改动)。
- **Provider 差异必须显式存在**：改 Provider、run-control、能力或恢复状态前加载 [Provider 合同](../docs/agent/change-checklists.md#provider-或-run-control-改动)。
- **权限与 trust 不是一回事**：`full_access` 表示用户明确让 Provider 以本机权限运行，不是 Scry 提供更强隔离；仓库控制的 MCP、Hook、plugin、executable 仍须独立 trust/fingerprint 校验。观测 hook 可 fail open，执行 trust gate 必须 fail closed。
- **Renderer 不可信且无特权**：保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；Renderer 只能经 typed `window.scry` preload 调校验过的 main handler；禁任意命令、路径、URL IPC；不为开发便利放宽 CSP/sandbox。

## 已确认的权限策略（改动须维护者同意）

- 2026-09-21：项目 MCP、Codex Hook、OpenCode plugin 自动授权、不再弹确认窗；首次执行与指纹变化仍重验 canonical cwd 与内容/executable 指纹，校验失败必须拒绝。自动放行标 `source: auto`，不得显示成用户批准。
- 2026-10-15：已配对 owner 可经桌面端专用目录选择接口浏览宿主当前用户可读/遍历的任意目录（含用户目录外与符号链接目标）。浏览不授权；明确选择后由宿主校验并持久化项目 authority，发送时仍重验工作区授权与 trust/fingerprint。
- 用户目录文件预览默认允许，不逐目录弹窗：main 仍重验相对路径、canonical home containment 与文件类型；用户点击的文件链接可指向用户目录外，main 签发仅限单个 canonical 文件的内存只读引用。外部打开不按类型拦截（含可执行文件），交给系统默认应用。
- 真实后果：打开不可信仓库可能直接以本机用户权限执行其配置的代码。同一 macOS 用户下的并发攻击者不在信任模型内，不作更强承诺。

## 补充安全边界

- 保持启动环境清洗、打包资源 allowlist、sandbox preload CJS 与原生模块解包边界；App 只打包宿主 CLI `bin/scry-host`，不重新捆绑外部记录器 CLI（CI 由 `check:app-boundary` 与 `check:packaged-app` 强校验）。
- auth 与同 provider/profile operation 互斥；只停止登记且重验 identity 的进程，不用模糊 `pkill`。
- 自动化/破坏性测试用临时 workspace/userData，不写真实 `.scry` records、transcript 或 DB。
- macOS 与 Linux 共同维护：保留 Chromium sandbox，不用 `--no-sandbox`、默认禁用 GPU、改全局 Hyprland 配置或明文凭据后端换「能运行」；缺目标环境标未验证，不以另一端代替。

## 按任务加载

不预读全部文档；先按任务定位，只读相关小节。

| 场景 | 参考 |
|---|---|
| 领域边界与代码风格 | [检查清单](../docs/agent/change-checklists.md)（按受影响领域展开；代码风格见 [代码合同](../docs/agent/change-checklists.md#代码合同)） |
| 编排、daemon、内置 MCP、会话间消息 | [架构 · daemon、编排与内置 MCP](../docs/agent/architecture.md#daemon编排与内置-mcp)、[对应检查清单](../docs/agent/change-checklists.md#编排--daemon--内置-mcp-改动) |
| 领域概念与命名 | [GLOSSARY.md](../GLOSSARY.md)（冲突先说明差异，确认后同变更更新） |
| 验证范围、本机升级与 Pi 联调 | [验证与交付](../docs/agent/verification.md)；开发体检、隔离 App、UI/对话调试与副作用取证先用 [`./bin/scry-dev`](../bin/scry-dev) |
| 改动用户可见功能或验证行为 | [verify-scry](skills/verify-scry/SKILL.md)（读对应 `references/features/`、核对副作用并同步地图，汇报分开写单测/真机/未验证） |
| 多执行方协作、test 实例真机验收与核验 | [协作与验收经验](../docs/agent/acceptance-and-handoff.md) |
| PR、分诊、评审与 CI 门禁 | [贡献指南](../CONTRIBUTING.md)、[PR 工作流](../docs/agent/pr-workflow.md)、[CI 接线](../docs/agent/validation-workflows.md)（分诊用 [contribution-triage](skills/contribution-triage/SKILL.md)） |
| 界面样式、UX 文案与体验打磨 | [设计系统](../DESIGN.md)、[scry-design-system](skills/scry-design-system/SKILL.md)、[software-craft-glossary](skills/software-craft-glossary/SKILL.md) |
| 性能分析、指标与门限 | [性能闭环](../docs/performance-loop.md)、[scry-performance-climb](skills/scry-performance-climb/SKILL.md) |
| 内存与子进程生命周期边界 | [memory-and-process-lifecycle.md](../docs/agent/memory-and-process-lifecycle.md) |
| 私有内网资料 | `.claude/company-context.local.md`（已 gitignore；缺失按公开默认工作） |

## 工作流要点

细节见 [验证与交付](../docs/agent/verification.md)、[PR 工作流](../docs/agent/pr-workflow.md) 与 [CI 接线](../docs/agent/validation-workflows.md#merge-required-checks)；这里只留跨任务判断依据。

- **开发与变更验证**：默认用 `./bin/scry-dev`（等价入口：`npm run --silent devctl --`）。先跑 `./bin/scry-dev doctor` 体检；用 `./bin/scry-dev verify plan --changed` 区分本地检查、预计 CI 与合并门禁，再选适用的 `./bin/scry-dev verify run --changed`。隔离实例、UI/对话调试和状态回读按 [verify-scry](skills/verify-scry/SKILL.md#测试环境) 操作。
- **验证分级**：L0 只跑改动相关单测与类型检查；L1 跑适用门禁一次、全量交 CI；L2 对确切候选提交跑所需 CI 并核对产物；L3 真实 Provider/真机验收按影响执行。默认不打包不安装；验证 App 行为用独立 `userData` + 临时工作区的 test 实例（`SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`、CDP、完事按 PID 清理），细则见 [协作与验收经验](../docs/agent/acceptance-and-handoff.md)。
- **macOS 构建、验包与安装**：统一按 `~/.agents/skills/scry-macos-install/SKILL.md`，在冻结提交的独立干净检出里构建：`npm ci` → `npm run build` → `node scripts/run-electron-builder.mjs`（以 `package.json` 实际脚本为准；没有 `build:cli` 时不自行找替代）。先用 `validate-app.sh` 验包并要求 `smokeExit=0`，再 `install-app.sh` 只读预检、最后 `--apply`；不要跳过验包直接装，也不要改源码或签名来绕过失败。
- **新 CDHash 首次启动被 SIGKILL**：在 agent shell 里首次直接 spawn 新签名 App，可能停在 `_dyld_start`，约 11 秒被 macOS provenance/syspolicyd 以 `SIGKILL` 杀死，smoke 报 `等待 Electron CDP target 超时` 且 `signal=SIGKILL`；旧 CDHash 正常不代表新包坏了。不要因此开启 Developer Mode、关闭 SIP 或重做构建。用 `launchctl submit` 在同样的临时 `HOME`、`userData` 和测试环境（`SCRY_TEST_APP=1`、`SCRY_TEST_LOGIN_START_LABEL`/`_DIR`/`_UNIT`、`SCRY_ELECTRON_SMOKE_PROVIDER=1`、`SCRY_DAEMON_SMOKE_PROVIDER=1`、`SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`、`SCRY_REMOTE_HOST=0`）下从 launchd 启动一次，等 `/json/list` 出现 `page/title=Scry` 后 `launchctl remove`，再重跑 `validate-app.sh`。
- **安装收尾**：`cold-backup.py` 备份约 20GB/64 万文件可能耗时数分钟，不要中断；安装后核对 `/Applications/Scry.app` 的 app.asar、CDHash、`codesign --verify --deep --strict`，以及 `scry-host status --json` 的 `daemon.build`、`activeRuns=0`、`remoteEnabled=true`，并 `open -g /Applications/Scry.app` 确认 GUI 启动。
- **合并前必需检查**：只等 `node`（类型检查、边界检查与桌面构建）、`unit` + `unit-coverage` 与 `daemon-orchestration` 通过，不等 `packaged-electron` 与 `Performance Check`。等单个 CI run 用 `bash scripts/wait-ci.sh <run-id> [owner/repo]` 放后台任务，不固定 sleep 轮询。
- **失败先取证**：保留完整日志、退出码、提交与环境；超时先查负载，排除负载后最多单跑一次复核，仍失败即诊断，不靠重跑碰运气。
- **分支与合并**：常规交付走任务分支与 PR，不直推 `main`、不强推；同步 `main` 解决冲突用 merge 不用 rebase（PR 与 `main` 冲突时 CI 不触发）。执行方不自合并、不 approve；核验方核验通过后可直接 squash 合并 PR（维护者 2026-12-14 授权）；发版与关他人 PR 仍须维护者明确要求。
- **提交身份**：禁止公司内部邮箱进入提交历史（`.githooks/pre-commit` 与 `pre-merge-commit` 自动拦截，首次或升级钩子运行 `npm run hooks:install`）；维护者提交保持 `bingjiang0611 <307659028+bingjiang0611@users.noreply.github.com>`（临时 worktree 用 `git -c` 覆盖，不改全局配置）。内部邮箱若已进已推历史，停下报告，不自行改写。

<!-- review-kit:pre-commit-self-review -->
## 提交前自审与 PR 审查跟进

即使未触发 `review-kit` skill，每次改代码都必须按以下顺序走完闭环，再向用户汇报完成（命令兜底与标注细则见 [review-kit](skills/review-kit/SKILL.md)）：

1. **先本地验证**：改动后先跑本次相关的本地检查（typecheck / 受影响单测等）；失败先修复，不进入自审。纯文档改动按 [纯文档或 Agent 配置](../docs/agent/verification.md#纯文档或-agent-配置) 只做 `git diff --check` 与引用核对。
2. **完整跑完 `review-kit auto`**：代码改动在本地验证通过后执行 `review-kit auto --repo . --source agent`，必须等它完整结束，不得因等待久或工具默认超时提前杀掉（quick 单次模型调用默认上限 300 秒，standard 约 600 秒；长时间运行改用后台任务继续等结果）。处理 `important` 问题后重跑受影响验证与自审。**自审通过前不得向用户汇报完成。**
3. **提交推送并创建 PR**：自审无未处理 `important` 后，在未合入的任务分支只提交本任务改动并推送，创建或更新该分支的非 Draft PR（已有 PR 时直接推送新提交）。已合入 main 的分支不能再承接新任务；有后续改动时从最新 `main` 新建任务分支并开新的 PR。
4. **监听 PR 审查**：非 Draft PR 开出、草稿 PR 转为 Ready for Review、或非 Draft PR 推新提交后，运行 `review-kit wait-pr --repo .`（无本机 CLI 时按 skill 用 `gh pr view` 轮询，最多 15 分钟；超时如实汇报，不得当作审过）；草稿阶段默认不审，不用等。
5. **核实修复、回填标注（最多 3 轮）**：逐条回代码核实，成立的修复并重验、重跑自审后推到同分支，不成立的写清代码依据；在 PR 回复 `<!-- review-kit:labels commit=<完整SHA> -->` 标注每条去向（`fixed` / `wrong` / `intentional` / `harmless` / `harmful`，除 `fixed` 外写理由）。推修复触发的新评论回到第 4 步，最多 3 轮；第 3 轮后仍有 `important` 停下向用户汇报。**PR 审查跟进结束（或确认 `wait-pr` 超时，或 PR 审查跟进不适用：没有 PR / 仍为草稿）后才向用户汇报最终结果。**

最终汇报简述“本地自查/快审结论、关键依据、PR 链接（如有）、回填结论（如有）与未验证项/阻碍”；没有 PR 时省略 PR 链接与回填结论，仍为草稿时保留 PR 链接、只省略回填结论。
<!-- /review-kit:pre-commit-self-review -->
