# 排队消息与 Steer

## Sub-features

- 本地队列：当前任务结束后依次发送，支持图片/附件、编辑、移除、取消编辑。
- 宿主队列：宿主保存真实顺序；支持上移/下移、编辑、删除、放行挂起条目、改回排队和「插话」Steer。
- 插话状态：提交中、回执未知、被拒绝；未知条目会被挂起并挡住后面的消息。
- 只读设备：远端/手机看同一队列但不能改，提示去运行会话的 Mac 操作。
- 编辑语义：本地编辑把消息移到队尾；宿主编辑原地改写；自动发送跳过正在编辑的条目。

## How to get to it (user POV)

任务运行中在输入框再发一条，消息进入「等待运行」或「宿主队列」。输入框上方点每行的编辑、移除、上移/下移、放行或「插话」。远端会话里看只读提示。

## 怎么验证

- 单测：`npx vitest run src/renderer/conversation-queue-steer.test.ts src/renderer/steer.test.ts src/renderer/hooks/host-queue-model.test.ts src/renderer/hooks/use-active-session-host-queue.test.ts src/daemon/queued-steer-daemon.test.ts src/daemon/local-ops/host-queue.test.ts src/host-runtime/orchestration/orchestrator-queue.test.ts`
- 渲染夹具：`npm run test:steer-ui` 和 `npm run test:remote-queue-ui`。它们是无 Scry 主进程/Provider 的隐藏 fixture，只证明组件状态和点击。
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，加 `npx vitest run src/daemon/host-process-managed-queue-steer.test.ts src/host-runtime/orchestration/orchestration-d1-queue-steer.test.ts`。
- 核对副作用：宿主队列在 daemon/会话记录里保存真实顺序；重启或重开后顺序和挂起状态还在；插话未知条目不会自动发出，后面的条目也一起等。
- 编辑后实际发送的内容和顺序要对上；删除未知条目不撤回、不重发，回执仍保留。

## Gotchas

- 以前把界面上的乐观队列当成宿主队列。以宿主返回的队列和重启后的读回为准。
- 文案里的 pending/unknown 不是「稍后再试」：消息已经交出去，不能撤销；未知会阻塞后续消息。
- 许多 Provider 的插话/Steer 能力受限，甚至不留下会话事件；没有能力或回执时写未验证，不能靠「按钮点到了」判送达。
- 发给忙碌目标时可能只是排队并带等待回执，不等于已经开始运行。
- 远端队列是只读的；按钮缺失是有意边界，不要当功能回归或绕过在远端修改。
- 重启/重连后读回宿主队列；只在本窗口内存里排好序不算持久。
