# 对话分叉

## Sub-features

- 从已完成轮次创建分支：新会话共享分支点之前的历史，之后各自独立。
- 失败恢复：失败轮次显示「从失败处恢复」，从该轮创建恢复分支。
- 边界校验：需要 Provider 原生 turn 边界；没有边界或 Provider 不支持时不显示/不执行。
- 结果核对：请求结果未知时显示「核对 / 继续原分支」，不自动重建。
- 限制：创建分支不发送消息、不回退文件；侧边会话没有原生分叉入口。

## How to get to it (user POV)

打开一个托管对话，在 assistant 轮次底部点「在新会话中分支」；失败轮次点「从失败处恢复」。分支创建后从侧栏打开新会话看历史，再继续发送。

## 怎么验证

- 单测：`npx vitest run src/main/conversation-fork.test.ts src/main/conversation-fork-side-chat.test.ts src/renderer/components/ConversationView-fork.test.ts src/main/providers/session-fork-boundary.test.ts src/main/providers/pi-history-fork.test.ts src/main/providers/qoder-fork-identity.test.ts`
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，并跑 `npm run test:conversation:ipc:prebuilt`。
- 核对副作用：新会话有独立 conversation id 和持久记录，分支点前后的 turn 数量与内容正确；原会话不变。
- 创建分支不应触发 Provider 调用、发送消息或回退工作区文件；分支后发送一条，只进入新会话。
- 请求结果未知时重开看到恢复入口；点核对只复用同一条请求，不重复创建第二个分支。

## Gotchas

- 只看新会话出现在侧栏不算通过；要重开并读回历史和会话归属，确认不是前端复制出来的临时行。
- 共享历史是只读副本，不代表文件也被复制或回退；工作区仍共用。
- Pi 等 Provider 可能要求先选 Profile 并明确完全访问，缺条件会拒绝；`Provider 不支持` 不能假装成功。
- 侧聊里没有原生分叉按钮是设计，不要为它强加失败路径。
- 结果未知时重试可能首次执行；不要自动重建，也不要一次点击派发两次。
- 原会话和分支共享分支点前的只读历史；确认原会话没被改成子会话或被删。
