# 阿里钉

## Sub-features

- 右侧工作台的「阿里钉」只读页签：默认展示最近 3 天活跃会话（来自 `dws chat message list-all`），带最后发送人、摘要和时间；可切换到「未读」「@我」分组。
- 搜索框按会话名搜索当前账号的全部会话（最近活跃摘要优先，再扫描最多 500 个会话）；点会话进入详情，窄栏切换列表/详情，宽栏并排。
- 消息详情：引用上下文、表情 chip、图片预览、文件按需下载、多选消息引用到当前输入框；有 `nextPage.time` 时按「加载更早消息」向前分页。
- 登录状态、会话加载/搜索空态、错误提示和重试；页签重载后保留。
- Agent 内置 MCP `dingtalk.read` 工具组（`scry_dingtalk_*`）：按需读取会话、消息和附件；默认开启，可在页签顶部「Agent 读取」弹层关闭。会话搜索同时返回最近活跃摘要并扫描全部会话名。

## How to get to it (user POV)

打开会话右侧工作区，点 `＋` → 「阿里钉」。默认在「最近」分组，可切换「未读」「@我」或用顶部搜索框搜索全部会话；点会话进入消息详情。勾选消息后点「引用到输入框」。页签顶部「Agent 读取 · 开启/关闭」打开弹层查看账号级只读授权说明并切换；Agent 在会话里通过 `scry_dingtalk_*` 工具读取钉钉内容。

## 怎么验证

- 单测：`npx vitest run src/main/dingtalk/client.test.ts src/main/dingtalk/normalize.test.ts src/daemon/mcp/groups/dingtalk.test.ts src/daemon/mcp/injection-service-session-groups.test.ts src/preload/index.test.ts src/renderer/right-surface.test.ts src/renderer/right-surface-tabs.test.ts scripts/daemon-ipc-matrix.test.ts`
- 真实 App：`./bin/scry-dev app start --provider smoke --home empty`，点右侧工作区 → `＋` → 「阿里钉」；确认页签创建、未登录空态、重试和重载后页签保留。真实登录态需要本机有可用 `dws` 账号。
- 核对副作用：下载文件只写入隔离 `userData/dingtalk-media/`；引用写入当前草稿；消息文本不整体落盘；切换「Agent 读取」后读回 `userData/dingtalk.json` 的 `agentRead`（默认未写表示开启，显式关闭写 `false`），并确认 `scry_capabilities` 在关闭后不再出现 `scry_dingtalk_*`。Agent 工具走真实 `dws` 并返回明确错误。
- 没有 `dws` 登录态时只验证空态/错误态，不把隐藏 fixture 当作端到端通过。

## Gotchas

- `dws` 自己管理认证；Scry 不读取 `~/.dws/token.json`。测试实例 HOME 为空时会显示未登录。
- 真实企业账号可能返回 `ENTERPRISE_NOT_AUTHORIZED`；这是账号或组织权限阻碍，不是 UI 失败。
- 列表输入统一走 `chat +chat-messages`（群聊与单聊都支持）；`+conversation-list` 只用于扫描全部会话名。
- 未读数来自 `+unread-chats` 只有会话 id 与名称，界面只显示未读圆点，不显示数字。
- 消息全文搜索 `dws chat message search` 已接通主进程与 preload，但界面临时没有独立入口；`dws chat +search-msg` 实测常返回空结果，不使用。
- 文件下载是按需触发，不自动下载，也不直接写用户工作区；远端文件名不可信。
- Provider 是否实际授予 `dingtalk.read` 工具组取决于其 MCP 路径，需要真实验证。
