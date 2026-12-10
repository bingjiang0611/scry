# P3 附录 · IPC 路由矩阵：跨会话消息（生成文件）

本文件由 `node scripts/daemon-ipc-matrix.mjs --write` 从源码生成，`scripts/daemon-ipc-matrix.test.ts` 在漂移时失败。不要手工编辑；改 `scripts/daemon-ipc-routing-session-messaging.json` 后重新生成。判定规则与其余 channel 见 [P3-ipc-matrix](P3-ipc-matrix.md)。

| channel | 去向 | op(method) | 用户路径 | 差异与分工 | 依据 |
|---|---|---|---|---|---|
| `sessionMessaging:grantDecision` | new-op | `sessionMessaging:grantDecision` | session-messaging | — | 首次发消息的授权窗（W32-C §8）：三个选项落成一条 grant 命令，只有用户能写 |
| `sessionMessaging:grants` | new-op | `sessionMessaging:grants` | session-messaging | — | 跨会话消息的授权列表（W32-C §8）：grant 只存在于 daemon 的编排库，main 没有第二份状态 |
| `sessionMessaging:revoke` | new-op | `sessionMessaging:revoke` | session-messaging | — | 撤销一条授权（W32-C §8）：写 session_message.revoke，撤销后同一对会话回到无授权即拒绝 |
| `sessionMessaging:setEnabled` | new-op | `sessionMessaging:setEnabled` | session-messaging | — | 会话头部「跨会话消息」开关（W32-C §8）：关闭时撤销该会话的 grant 与凭据 |
| `sessionMessaging:stopAll` | new-op | `sessionMessaging:stopAll` | session-messaging | — | 会话头部「停止全部」（W32-C §8）：一条 session.stop_subtasks 命令，停掉该会话的 agent 子任务 |
