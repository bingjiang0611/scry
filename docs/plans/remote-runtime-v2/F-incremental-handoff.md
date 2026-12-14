# F · 增量交接

属于 [V2-alignment](V2-alignment.md)。状态见 [W25 报告](handoff/reports/W25.md) 第 7 项。

## 问题

`prepareConversationHandoff` 的 `missingItems` 由归档与原生会话的成员差算出。Provider 会话一旦消失
（换 Provider，或原生续接失败），这份「缺什么」就失去可靠基准：要么整段重发，要么无法续接。

## 设计（参照 t3 `ContextHandoffService.ts` 的 `prepareProviderHandoff` / `prepareForkDelta`）

- 游标落在 `orch_handoff_cursor.synced_through_ordinal`（迁移 V16），主键是 `(provider,
  native_session_id)`。没有行就是「无游标」，按整段交接处理；未知不等于 0。
- 交接范围：`ordinal > 游标` 的可见轮次，按 ordinal 升序。裁剪落在轮次上，不落在 item key 上——
  同构消息的 key 会撞，按 key 过滤分不出轮次（实测：先按 key 做的用例在有修复与无修复时都红）。
- 游标只增不减，且只在交接真的投递出去之后推进。
- 预算沿用 `handoffBudget` 的记账（不是 tokenizer 输出，也不是账单证据）。超预算截断由既有
  `selectHistory` 完成（t3 的优先级：最后一条 user、最后一条 assistant、第一条 user、再由新到旧），
  `handoffCoverage` 在交接正文里写明 selected / omitted，读者据此区分整段与部分。
- 无身份不查询：`readHandoffSynced` 缺少 provider 或 native session id 时返回 null，不把 Provider 下所有
  会话的最大值当成答案（那会把别的会话的游标安到新会话上）。

## 实现位置

| 环节 | 位置 |
|---|---|
| 游标表 | `src/host-runtime/orchestration/schema.ts`（V16，`orch_handoff_cursor`） |
| 读写 | `src/host-runtime/orchestration/provider-session-records.ts` 的 `recordHandoffSynced` / `readHandoffSynced` |
| 决策 | `src/shared/conversation.ts` 的 `planConversationContinuation`（第 4 个参数） |
| 宿主读口 | daemon op `agent:handoffCursor`（`src/daemon/local-ops/host-queue.ts`），daemon 在建会话服务时注入 `handoffCursor`（`src/daemon/host-process.ts`） |
| 发送侧 | `src/main/conversation-send.ts` 取游标并交给 planner；取不到按「无游标」处理 |
| 终态写回 | `src/daemon/orchestration-run-terminal.ts` 的 `terminalHandoffCursor`，由 `orchestration-authority.ts` 的 `onTerminalRecorded` 调用 |

## 测试

- `src/shared/conversation-plan.test.ts`：只补增量、无游标整段、游标越界为空；去掉按轮次裁剪后前两条变红。
- `src/host-runtime/orchestration/provider-session-synced.test.ts`：没有行不是 0、不回退、同一原生 id 换 Provider 是另一条会话、无身份不查询、无身份不写。
- `src/daemon/orchestration-a3-terminal.test.ts`：终态后游标等于该轮 ordinal；去掉写入后游标仍为 NULL。

## 未做

没有用真实 Provider 演练一次「切 Provider 后只补增量」，所以 F 是**接口级**完成。
