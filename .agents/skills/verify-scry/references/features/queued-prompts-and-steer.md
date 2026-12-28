# 排队消息与 Steer

## Sub-features

- 宿主确认的委派进度通知在桌面队列中只显示进展提示，悬停也不显示内部任务引用。普通用户和 Agent 的同文消息保留原文。通过 `src/daemon/agent-wake.test.ts` 和 `src/renderer/host-queue-panel.test.tsx` 同时核对实际排队内容、顺序与展示。真实桌面打开队列，确认编辑和删除按钮的文字各占一行。

- 本地队列：当前任务结束后依次发送，支持图片/附件、编辑、移除、取消编辑。
- 宿主队列：宿主保存真实顺序；支持上移/下移、编辑、删除、放行挂起条目、改回排队和「插话」Steer。
- 插话状态：提交中、已受理待确认、回执未知、被拒绝；受理不等于送达，未知条目会被挂起并挡住后面的消息。 主机核实前不可编辑、放行或再次插话。未知时可明确改回排队或删除。重启和迟到回执只能影响原尝试，不能重复调用或消费新内容。
- 只读设备：远端/手机看同一队列但不能改，提示去运行会话的 Mac 操作。
- 编辑语义：本地编辑把消息移到队尾；宿主编辑原地改写；自动发送跳过正在编辑的条目。运行时管理的委派唤醒只能由宿主带 refs 内部重写，用户编辑会被拒绝。

## How to get to it (user POV)

任务运行中在输入框再发一条，消息进入「等待运行」或「宿主队列」。输入框上方点每行的编辑、移除、上移/下移、放行或「插话」。远端会话里看只读提示。

## 怎么验证

- 单测：`npx vitest run src/renderer/conversation-queue-steer.test.ts src/renderer/steer.test.ts src/renderer/hooks/host-queue-model.test.ts src/renderer/hooks/use-active-session-host-queue.test.ts src/daemon/queued-steer-daemon.test.ts src/daemon/local-ops/host-queue.test.ts src/host-runtime/orchestration/orchestrator-queue.test.ts src/host-runtime/orchestration/projection-queue.test.ts`
- 渲染夹具：`npm run test:steer-ui` 和 `npm run test:remote-queue-ui`。它们是无 Scry 主进程/Provider 的隐藏 fixture，只证明组件状态和点击。
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，加 `npx vitest run src/daemon/host-process-managed-queue-steer.test.ts src/host-runtime/orchestration/orchestration-d1-queue-steer.test.ts`。
- 核对副作用：宿主队列在 daemon/会话记录里保存真实顺序；重启或重开后顺序和挂起状态还在；插话未知条目不会自动发出，后面的条目也一起等。
- 编辑后核对实际发送的内容和顺序。构建后运行 `node scripts/electron-security-smoke.mjs --dev-steer-only`，删除回执未知的条目前，用排队项的 `runId` 查宿主队列，取本次插话的 `steerEvidence.messageId`。删除后按它核对原轮次界面和归档中的未知回执，再查受控 Provider 记录，确认没有重发，后续消息只派发一次。
- 用 `host-process-managed-queue-steer.test.ts` 核对排队消息开始派发时立即成为会话的当前运行。Provider 尚未接收时显示「当前轮仍在投递」。检查原队列编号、命令、实际执行和归档能对应，成功与失败都要释放当前运行。取消、重启或旧回执迟到时，不得覆盖已开始的下一轮。 若上一轮恰好已结束，请求可能从已记录直接进入派发。用 `projection-queue.test.ts` 再核对该路径和重放后的任务归属。
- `src/daemon/host-process-queue-edit.test.ts` 通过隔离 daemon 检查，用户编辑只替换待发指令中的正文，附件、模型、Provider、权限、原始受理回执均保留。核对后续 Provider 实收和队列清空。自动唤醒、审批消息、状态未知或原文无法核对时，编辑必须被拒绝。 统一对话的编辑正文若以 `/` 开头，应拒绝保存并保留原排队内容。路径在说明文字之后、或原生会话使用合法命令不受影响。

## Gotchas

- 以前把界面上的乐观队列当成宿主队列。以宿主返回的队列和重启后的读回为准。
- 文案里的 pending/unknown 不是「稍后再试」：消息已经交出去，不能撤销；未知会阻塞后续消息。
- 许多 Provider 的插话/Steer 能力受限，甚至不留下会话事件；没有能力或回执时写未验证，不能靠「按钮点到了」判送达。
- 发给忙碌目标时可能只是排队并带等待回执，不等于已经开始运行。
- 远端队列是只读的；按钮缺失是有意边界，不要当功能回归或绕过在远端修改。
- 重启/重连后读回宿主队列；只在本窗口内存里排好序不算持久。
- 编辑排队消息后该轮正文的版本会前进，增量读取按新版本拿回替换文案；旧 Pi 别名游标只在归属同一会话时读写。
