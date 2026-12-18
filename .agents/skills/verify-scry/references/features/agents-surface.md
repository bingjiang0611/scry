# Agents 面板与子 Agent

## Sub-features

- Agents 页签：列出当前会话的子 Agent，顶部汇总运行/失败/停止/未知数量。
- 每个子 Agent：名称、短 ID、状态和状态来源、工具调用数、开始时间、最近活动。
- 证据来源：状态有真实工具/生命周期证据；没有证据显示未知，不猜。
- 协作入口：会话协作树的 `Agents N` 按钮打开 Agents 面板；最近动态和其他协作根可跳转。
- 空态与失败：没有子 Agent 显示空态；协作查询失败时保留已有 roster。

## How to get to it (user POV)

打开一个可能有子 Agent 的托管对话，在右侧工作台点 `＋` 选「Agents」；或点对话里的协作按钮 `Agents N`。点某一行看它的状态来源和最近活动。

## 怎么验证

- 单测：`npx vitest run src/renderer/agent-panel.test.ts src/renderer/agent-panel.test.ts src/renderer/hooks/useAgentSession.test.ts src/daemon/mcp/agent-caller.test.ts src/daemon/mcp/groups/session.test.ts src/daemon/session-messaging.test.ts`
- 渲染夹具：`node scripts/session-messaging-ui-smoke.mjs` 的 roots/badge/card 场景；只证明组件渲染和交互。
- 真实 App：打开有子 Agent 工具调用的会话，或运行 `npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only` 后检查真实 trace。
- 核对副作用：子 Agent 记录来自真实 trace/归属工具调用；状态、工具计数和最近活动与记录一致，重开仍相同。
- 没有子 Agent 时必须为空态；协作查询失败不能把 roster 清成空。

## Gotchas

- 以前协作查询失败会把 roster 清掉；保留已有信息并显示查询失败，不能显示成没有子 Agent。
- 状态要保留 `statusSource`，running/pending 不能只看名称；工具数只算归属于该子 Agent 的真实 `tool/tool_result` 并去重。
- 不能根据模型回复里的「我创建了子 Agent」猜；没有证据就是未知。
- 隐藏 fixture 不覆盖 daemon 证据链；不要把渲染结果当真实子 Agent 已运行。
- 活跃根、嵌套子会话和已停止的会话要分别验证，不能都归到主会话。
- 面板里点到的会话要核对 conversation id 属于当前根，不能只看到名称相似。
