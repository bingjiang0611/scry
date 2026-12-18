# 终端

## Sub-features

- 终端面板：多终端标签页、新建、关闭、重启、清空显示、复制/粘贴和调整大小。
- Shell 生命周期：绑定项目时从工作区启动，未绑定时从用户主目录开始；Shell 退出后显示终态。
- 录制与回放：记录终端输出；历史列表按 ID 分页，可只读打开、回放、删除录制。
- 证据：终端命令、输出和 exit 状态进入 trace/terminal evidence，来源与当前目录明确。
- 上限与恢复：标签页上限、重启/重载后恢复或诚实显示「没能核对原有终端」。

## How to get to it (user POV)

打开会话，右侧 `＋` →「终端」。点 `＋` 新建标签，直接在终端输入命令；点工具栏历史图标看录制，点回放只读打开；点清空只清显示。

## 怎么验证

- 单测：`npx vitest run src/renderer/hooks/terminal-evidence.test.ts src/renderer/terminal-history.test.tsx src/renderer/terminal-recording-replay.test.ts src/daemon/host-process-terminal.test.ts src/main/bootstrap/terminal-daemon.test.ts src/main/remote/host-local-ops-terminal.test.ts`
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-terminal-only`；终端队列/转向用 `node scripts/electron-security-smoke.mjs --dev-steer-only`；daemon 终端链路可跑 `npm run build && node scripts/daemon-mode-smoke.mjs`。
- 核对副作用：在临时目录运行写文件命令，读回文件和 shell exit 状态，确认 cwd 正确且对应进程真实退出。
- 清空显示后进程仍在继续，录制仍在；关闭标签页终止自己启动的 Shell；重启替换会话且旧残留清掉。
- 录制回放只读展示保存内容、不启动新 Shell；打开历史后删除录制，磁盘文件和索引都消失。

## Gotchas

- 终端里出现一行字不等于命令执行成功；要查真实文件/退出码/录制和进程状态。
- 清空显示不是清录制或杀 Shell；用错会误判「命令没跑」或泄漏进程。
- 重载后终端可能恢复未核验，不能显示成还在运行；恢复失败要如实显示。
- 录制内容可能含密钥，不写进仓库或公开日志；清理按 PID，不用 pkill。
- 隐藏 fixture 不能证明 PTY/daemon/远端主机终端；用真实 App 和临时 HOME 验证。
- 关闭标签后按 PID 确认该 Shell 已退出；只看到标签消失不算终止。
