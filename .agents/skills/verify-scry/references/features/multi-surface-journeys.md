# 跨界面联合路径

## Sub-features

- 多会话隔离：切换会话时草稿、滚动、队列、侧聊、右侧页签和运行状态不串会话。
- 唯一会话行：一个 App 会话只有一行，pending session 绑定真实 run，不留影子行。
- 快捷键与指针：真实组合键、菜单和点击命中可见目标，不被遮挡元素或错误行接收。
- 重启与重载：崩溃/重载后恢复会话、轮次、终端归属、草稿和排队，不假装成功。
- 跨面边界：侧聊/父子会话/远端/归档与删除的共享引用和本地/远端身份区分；侧栏「调度」进入的子对话、右侧 Agents 面板与返回主对话保持同一选中上下文。

## How to get to it (user POV)

同时打开两个会话并分别发送/排队；切换后继续输入；用快捷键打开面板或发送；退出/强制重启后重开 App 看原会话；从侧聊/远端/归档跳转后核对归属。

## 怎么验证

- 单测：`npx vitest run src/renderer/session-capability-contract.test.tsx src/renderer/session-selection.test.ts src/renderer/conversation-viewed-sessions.test.ts src/renderer/sidebar-activity-side-chat.test.ts src/renderer/app-interaction-wiring.test.ts src/main/bootstrap/session-catalog-single-row.test.ts src/main/bootstrap/session-lifecycle-daemon.test.ts src/main/bootstrap/session-selection.test.ts`
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，以及 `node scripts/electron-security-smoke.mjs --dev-conversation-ownership-only`。
- 侧栏调度：隔离 test 实例中切换「会话 / 调度」与「按项目 / 按动态」，核对同一会话可达、重新打开后分区恢复；从调度打开主对话、子对话和返回，确认左右侧栏/Agents 面板同步与再委派历史保留，且没有新增发送或委派。远端用既有 `desktop-remote-ui-smoke.mjs --scenario=project` 夹具核对同名项目隔离。
- 重载/恢复：`node scripts/renderer-crash-recovery-smoke.mjs`；涉及真实 Provider 的恢复用 `session-restore-provider-smoke.mjs`（会消耗额度，先获授权）。
- 核对副作用：切换后旧会话不再收到新事件，每个会话的草稿/队列/归档身份正确；重启后读回同一 conversation id、轮次和状态。
- 组合键通过 CDP 带正确 modifier 派发，并用 `performance.timeOrigin` 证明真的重载；不要用合成 `.click()` 绕过遮挡。
- 全量走查时从功能地图顶部走到末尾，再跑本文件；记录未自动化的原生拖放/菜单路径为未验证。

## Gotchas

- 以前两次假通过：一是「界面没报错」但被杀轮次没有中断提示且恢复后消失；二是合成 ⌘R 未带 Meta 导致根本没重载。先证明动作和状态都发生。
- 隐藏 fixture 和单个组件测试不能证明跨主进程/IPC/落盘隔离；用真实 App 或对应 IPC 检查。
- `runUiCampaign` 只认合并后的结果行，不看退出码；负向对照要真的失败，否则测试是空的。
- 测试结束后按 PID 清理自己启动的 Electron/daemon，避免影响后续测试；Electron 后 Node 单测 ABI 不匹配先 `npm rebuild better-sqlite3 node-pty`。
- 原生文件拖放、系统菜单、真实 iPhone 配对等无法自动化的路径要明确标手动/未验证，不编造证据。
