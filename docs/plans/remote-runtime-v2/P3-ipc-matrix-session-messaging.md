# P3 附录 · IPC 路由矩阵：跨会话消息（生成文件）

本文件由 `node scripts/daemon-ipc-matrix.mjs --write` 从源码生成，`scripts/daemon-ipc-matrix.test.ts` 在漂移时失败。不要手工编辑；改 `scripts/daemon-ipc-routing-session-messaging.json` 后重新生成。判定规则与其余 channel 见 [P3-ipc-matrix](P3-ipc-matrix.md)。

| channel | 去向 | op(method) | 用户路径 | 差异与分工 | 依据 |
|---|---|---|---|---|---|
| `sessionMessaging:grantDecision` | new-op | `sessionMessaging:grantDecision` | compose | — | 兼容升级前的待确认请求；新消息由宿主自动准入 |
| `sessionMessaging:grants` | new-op | `sessionMessaging:grants` | compose | — | 由 daemon 根据实际投递和运行记录读取协作树及授权列表 |
| `sessionMessaging:revoke` | new-op | `sessionMessaging:revoke` | compose | — | 撤销一条授权（W32-C §8）：写 session_message.revoke，撤销后同一对会话回到无授权即拒绝 |
| `sessionMessaging:setEnabled` | new-op | `sessionMessaging:setEnabled` | compose | — | 停用会话消息时撤销该会话的 grant 与凭据 |
| `sessionMessaging:stopAll` | new-op | `sessionMessaging:stopAll` | controls | — | Agents 看板按根运行停止协作子任务；未指定根时保留按会话停止的兼容入口 |
