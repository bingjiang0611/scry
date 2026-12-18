# 会话间消息

## Sub-features

- 发送：一个会话作为调用方给另一个会话发消息，支持自动、立即、排队、插话、重启模式。
- 首批授权：首次投递需要用户确认授权；自动授权显示为自动，不显示成用户批准。
- 消息卡：目标会话显示「跨会话消息」卡（目标、模式、投递状态、跳数、队列位置），来源会话显示「来自…的 agent」徽标。
- 协作状态：会话协作树和当前/其他协作根、运行状态；停止整组协作只停子任务。
- 错误与边界：被拒绝显示原因/错误码；目标不存在、无权限、未知投递不能伪装成已送达。

## How to get to it (user POV)

在已开启跨会话协作的会话里让 Agent 调用会话发送工具；或从协作提示里看授权确认。目标会话的对话流出现消息卡，来源会话里点来源徽标可跳转。

## 怎么验证

- 单测：`npx vitest run src/renderer/session-messaging-ui.test.tsx src/renderer/session-messaging-header.test.tsx src/daemon/session-messaging.test.ts src/daemon/local-ops/session-messaging.test.ts src/daemon/session-messaging-admin.test.ts src/renderer/hooks/host-queue-identity.test.ts`
- 渲染夹具：`node scripts/session-messaging-ui-smoke.mjs`。它 stub 了 IPC，只证明渲染、点击和状态文案，不证明 daemon。
- 真实一轮：`npm run build && node scripts/session-messaging-real-turn-smoke.mjs`。它会调用真实 Provider，消耗额度，只在获授权时运行。
- 核对副作用：目标会话确实新建 run 或进入队列表，投递回执和协作记录持久化，重开仍显示；被拒绝时没有目标 run。
- 检查目标忙碌时是 queued 并带回执，投递开始只算 started；没有回执时要显示未知，不自动重发。

## Gotchas

- 渲染夹具的通过不代表消息送达；必须核对 daemon/持久记录和目标 run。
- 旧错误码会映射：`session_message_not_granted` 对外是 `target_not_allowed`，不要按内部名写验收。
- 很多 Provider 的插话/Steer 不留会话事件；没有目标记录时只能证明调用和回执，不能宣称结果已验证。
- 首次发送未授权时失败是正确行为；不要把自动授权显示成用户批准。
- 停止协作只停协作子任务，不能把主会话和用户手动发起的任务一起停掉。
- 发送回执卡和来源徽标要在重启后仍能读回；只出现一次瞬时提示不算。
