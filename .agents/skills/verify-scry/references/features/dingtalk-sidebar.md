# 阿里钉

## Sub-features

- 右侧工作台的「阿里钉」只读页签：查看当前 `dws` 账号的会话和消息。
- 消息里的图片预览、文件按需下载，多选消息引用到当前输入框。
- 登录状态、未登录空态、错误提示和重试。
- Agent 内置 MCP `dingtalk.read` 工具组（`scry_dingtalk_*`）：按需读取会话、消息和附件；默认不授予，需在页签顶部显式开启「Agent 读取」。
- 钉钉页签顶部的「Agent 读取」开关：状态来自 `dingtalk.json` 的 `agentRead`，切换后原子写回配置。

## How to get to it (user POV)

打开会话右侧工作区，点 `＋` → 「阿里钉」。点页签切换；点「重试」重新检查登录态；点消息复选框后引用到输入框。需要 Agent 读取钉钉时，点页签顶部「Agent 读取」开启开关；Agent 在会话里通过 `scry_dingtalk_*` 工具读取钉钉内容。

## 怎么验证

- 单测：`npx vitest run src/main/dingtalk/client.test.ts src/main/dingtalk/normalize.test.ts src/daemon/mcp/groups/dingtalk.test.ts src/preload/index.test.ts src/renderer/right-surface.test.ts src/renderer/right-surface-tabs.test.ts`
- 真实 App：`./bin/scry-dev app start --provider smoke --home empty`，点右侧工作区 → `＋` → 「阿里钉」；确认页签创建、未登录空态、重试和重载后页签保留。真实登录态需要本机有可用 `dws` 账号。
- 核对副作用：下载文件只写入隔离 `userData/dingtalk-media/`；引用写入当前草稿；消息文本不整体落盘；切换「Agent 读取」后读回 `userData/dingtalk.json` 的 `agentRead`，并确认 `scry_capabilities` 只在开启后出现 `scry_dingtalk_*`。Agent 工具走真实 `dws` 并返回明确错误。
- 没有 `dws` 登录态时只验证空态/错误态，不把隐藏 fixture 当作端到端通过。

## Gotchas

- `dws` 自己管理认证；Scry 不读取 `~/.dws/token.json`。测试实例 HOME 为空时会显示未登录。
- 真实企业账号可能返回 `ENTERPRISE_NOT_AUTHORIZED`；这是账号或组织权限阻碍，不是 UI 失败。
- 文件下载是按需触发，不自动下载，也不直接写用户工作区；远端文件名不可信。
- Provider 是否实际授予 `dingtalk.read` 工具组取决于其 MCP 路径，需要真实验证。
