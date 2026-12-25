# 设置与后台服务

## Sub-features

- 设置弹窗：外观主题（浅色/深色）、已存档会话、后台服务三个分区。
- 后台服务状态：本机服务运行方式、PID/版本/配置摘要和问题提示；可重启、重新连接、退出 Scry 与后台服务。
- 登录时启动：写入/移除系统服务文件；冲突、不支持、测试实例和未打包构建显示原因。
- 允许命令行批准：控制 `scry-host` 是否可发起邀请/批准新设备；不会放宽 Agent 工具权限。
- 用量限额到期后自动继续：显示开关和将消耗额度的风险说明；无重置时间不重试。

## How to get to it (user POV)

点侧栏左下「设置」打开弹窗，左侧切换「外观」「已存档会话」「后台服务」。在「后台服务」点重启/重新连接/退出，或切换「登录时启动」「允许命令行批准」「用量限额到期后自动继续」。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/SettingsModal.copy.test.tsx src/renderer/theme.test.ts src/renderer/components/BackgroundServiceSettings.test.tsx src/main/background-service-actions.test.ts src/main/background-service-status.test.ts src/main/background-service-launch.test.ts src/main/background-service-login-start.test.ts src/daemon/usage-limit-resume.test.ts`
- 真实 App/服务：`npm run build && node scripts/login-start-smoke.mjs` 验证服务文件和最小环境启动/退出清理；`npm run build && node scripts/daemon-mode-smoke.mjs` 验证 daemon 运行链路。
- 开发 CLI：用 `./bin/scry-dev daemon start --provider smoke --home empty`、`daemon call <id> daemonInfo` 验证隔离服务。`db tables <id> --db orch --offline` 会停空闲 daemon，查询后用同一构建恢复；用 `daemon status <id>` 核对新 PID 和 build，最后用 `daemon stop <id>` 清理。`state snapshot --consistent` 和 `evidence --offline` 使用同一协调路径；目标为 App 时也会重启 App，避免 supervisor 提前拉起 daemon。
- 核对副作用：切换主题重开仍生效；重启/重新连接后读取新 PID/握手状态；退出后确认自己启动的 daemon 进程和 socket/锁已清理。
- 登录时启动要读回系统服务文件与权限（临时目录），测试实例不写真实系统服务；冲突时保持原文件不变。
- 命令行批准切换后检查持久设置和真实拒绝/允许路径；自动继续要有真实到期重置时间才重跑，否则不重试。

## Gotchas

- 测试实例默认禁止改系统登录服务；为了通过去改真实 LaunchAgent/systemd/钥匙串是越界。
- 「重启成功」不能只看按钮变回可点；要核对新进程、握手和旧 socket/锁清理。
- 命令行批准不等于 Agent 可批准，也不代表用户批准；别扩大权限语义。
- 自动继续会花额度，开关前必须写清行为；没有重置时间或关闭时必须不重试。
- 设置里失败要保留原因，刷新失败不能清空上一份已知状态或显示默认成功。
- 切换主题后核对渲染存储并重开；只看当前画面变色不算持久化。
