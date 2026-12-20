---
name: verify-scry
description: 改动 Scry 桌面端功能或自证其行为时使用：先读 references/features 对应小文件，按真实用户路径跑已有检查，核对写入、状态变化和重开回读等副作用，再同步更新功能地图并汇报；不用于纯样式、文档或发布流程。
---

# Verify Scry

功能地图在 [references/features/README.md](references/features/README.md)。不要一次读完整个地图；按改动命中的区域读对应小文件。

## 每次改完功能都走这四步

1. **先找功能区**：从地图索引定位；跨会话、快捷键、拖放或布局时再读 `multi-surface-journeys.md`。动手前读原文件，改完再读一遍。
2. **按小文件做检查**：运行「怎么验证」里的针对性单测和真实 App 检查，核对入口、取消、失败、空态和重开回读。关联检查也要跑。
3. **同步地图**：功能、入口、副作用或已知假通过有变化时，更新对应小文件；保持 4 节、大白话、约 30–40 行。没改行为就不要凑改动。
4. **向用户汇报**：说明读了哪个功能区、跑了哪些检查及结果、验证了哪些副作用、地图改了什么、哪些路径没验证。不要用「测试过了」代替证据。

## Proof bar

Do not submit "look, it opens" captures. A proof must exercise the production user path and show the observable result a skeptical reviewer would accept.

- Drive the running build through user-visible UI, registered keybindings, menus, and normal backend plumbing. Use CDP/`eval` to inspect state after the user path ran, not to invoke internal handlers as the primary proof.
- Run checks against the current build first. A capture against a stale bundle is not evidence.
- Read the relevant file under `references/features/`. Exercise every reachable entry point, mode, enabled gated variant, and the success / cancel / error / empty / persistence paths the change can affect.
- For broad regression sweeps, walk `references/features/README.md` top to bottom, then `multi-surface-journeys.md`.
- Show the trigger and the stable end state in the same recording or capture.
- Verify side effects, not just pixels or UI text: records and rows written (SQLite / JSON / archive / turn data), workspace files changed and read back, state surviving reload, app restart, reopen, or switch-away/switch-back, clipboard, IPC/daemon/Provider logs, or a remote/background task's final state. Real data writes and state changes are required proof; a badge, toast, label, or spinner is not.
- For remote, background, or delegated work, verify the final state on the side that actually ran it and read it back through the normal path; a local optimistic row is not proof.
- Mocks count only behind the same production boundary an unavailable external dependency would use. They do not count when they skip the renderer, main/preload IPC, a daemon, persistence, a Provider process, or the tool path under test.
- When a path is unreachable, name it, say what blocks it (account, OS, no Provider, no device), and cover the closest real path that remains. Report it as unverified, not passed.

## 测试环境

- 首选 `./bin/scry-dev`（也可用 `npm run --silent devctl --`）。先跑 `./bin/scry-dev doctor` 检查构建和 ABI，再用 `./bin/scry-dev app start --provider smoke --home empty` 启动当前代码、独立 `userData` 和临时工作区的 test 实例。无授权验收只走这个 smoke 路径：不登录、不复制真实 HOME 凭据，也不发真实 Provider 请求。
- 用 `./bin/scry-dev ui` 驱动 UI，或用 `./bin/scry-dev chat` 调试对话。保留 `app start` 返回的实例 ID。用 `./bin/scry-dev state`、`./bin/scry-dev db`、`./bin/scry-dev evidence` 核对副作用，再用 `./bin/scry-dev app restart <id>` 验证重启回读，结束用 `./bin/scry-dev app stop <id>`。
- 只有用户授权真实 Provider 调试/验收时才用 `--provider real`，并显式选 HOME：`--home real` 使用本机登录态，外部 Provider 可能读钥匙串、写真实 HOME 的原生记录；`--home staged` 仅对支持的 Provider 暂存获准的认证材料，不回写真实 HOME。不支持时报告阻碍，不自动退回 `--home real`。Scry 自己的 `userData` 仍隔离；真实 Provider 可能消耗额度。
- CLI 不适用时保留底层启动方式。只用临时 HOME、工作区和 `userData`，不碰用户正在用的实例、真实 `.scry` 或凭据：
  ```bash
  SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1 \
    HOME="$SCRY_TEST_HOME" npx electron . --user-data-dir="$TMP_USERDATA"
  ```
  需要组合键、重载或视口变化时加 `--remote-debugging-port=<port>` 并走 CDP；不要用 osascript，也不要创建临时钥匙串。该启动方式不覆盖正式安装首次启动访问钥匙串的路径。
- 不需要测原生文件夹框时，可在隔离 `userData/projects.json` 预置 `[{"cwd":"<工作区绝对路径>","lastOpenedAt":1}]`，并在报告里注明未覆盖原生对话框。
- 手动启动的场景结束后按 PID 清理自己启动的 Electron 和 test daemon，不用模糊 `pkill`。ABI 不匹配时先用 `./bin/scry-dev doctor` 取证，不要原地重建共享或主仓库 `node_modules`。
- 从 Scry daemon 启动的 shell 可能继承 `ELECTRON_RUN_AS_NODE=1` 和 `SCRY_DAEMON_*`；启动 test 实例前先检查并 `unset`，否则 Electron 会按 Node 运行，或测试实例误连真实 daemon 状态。
- Electron 内置 Node 与命令行 Node 的 ABI 不同（Electron 42 / Node 24 是 146，Node 22 是 127）。若 daemon 启动后退出或报 `daemon_ready_timeout`，先在 Electron 的 Node 模式（`ELECTRON_RUN_AS_NODE=1`）下确认 `better-sqlite3` 能加载；在隔离的依赖副本里用 `npx electron-rebuild -f -w better-sqlite3`，不要直接重建共享或主仓库的 `node_modules`。
- 现有 UI smoke 分两类：隐藏 fixture 只证明组件/渲染契约；`electron-security-smoke.mjs`、`desktop-remote-ui-smoke.mjs` 和 test 实例才覆盖 App 主进程/IPC。看清小文件里写的覆盖边界，别把 fixture 通过说成端到端通过。
- 真实 Provider 冒烟（如 `rewind-provider-smoke.mjs`、`session-restore-provider-smoke.mjs`）会消耗额度，只在本机已登录且用户授权时运行。

## 汇报格式

- 结论 + 验证范围（单测 / 真实 App / 未验证）。
- 功能检查：读了哪份小文件、执行了哪条命令、结果如何。
- 副作用：实际检查到的写入、状态变化、重开回读结果；未检查的明确写未检查。
- 地图同步：改了哪些小文件或为什么不需要改。
- 剩余阻碍与需要用户决定的事项；提交和推送状态分开写。
