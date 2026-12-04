# F · 增量交接

属于 [V2-alignment](V2-alignment.md)。

> 状态（2026-12-04，[W25 报告](handoff/reports/W25.md)）：设计已写入本节；游标列与纯规划器已实现并测试。
> **尚未接线**：运行路径不推进游标，切 Provider 与原生续接失败仍按归档成员集合算交接。见报告第 7 项。

**F1 问题的形状**
- 现状：`prepareConversationHandoff` 的 `missingItems` 由归档与原生会话的成员差算出。Provider 会话一旦消失
  （换 Provider，或原生续接失败），这份「缺什么」就失去了可靠的基准；要么整段重发，要么无法续接。
- 要做：给每个 Provider 会话记录「已同步到哪一轮」，让交接以轮次游标为准，而不是以成员集合为准。

**F2 设计**（参照 t3 `ContextHandoffService.ts` 的 `prepareProviderHandoff` / `prepareForkDelta`）
- 游标落在 `orch_provider_session.synced_through_ordinal`（迁移 V16）。旧行为 NULL：未知不等于 0，
  读到 NULL 时按「无游标」处理，即整段交接，与今天一致。
- 交接范围：`ordinal > 游标` 的可见轮次，按 ordinal 升序。
- 预算：沿用 `handoffBudget` 的记账（不是 tokenizer 输出，也不是账单证据）。**增量必须保序**，所以不再套用
  t3 的「最近优先」选择：从第一轮装不下的地方截断，其余记为 omitted，并在事件里写清覆盖范围。
- 覆盖记录：`handoffCoverageRecord` 产出 `fromOrdinal` / `throughOrdinal` / `selectedTurns` / `omittedTurns` /
  `truncation` / `wholeHistory`，由提交交接的一方写进事件，读者据此区分「整段」与「部分」。
- 游标推进：交接**提交成功之后**才推进到已投递的最后一轮。它描述的是「原生会话真的拿到了什么」，
  不是「我们打算发什么」；提交失败时游标不动。
- 换 Provider、原生续接失败需要新开会话时走同一条路径；无游标即整段。

**F3 实现与测试**
- 游标：`provider-session-records.ts` 的 `recordProviderSessionSynced`（只增不减）与 `readProviderSessionSynced`；
  `providersession-synced.test.ts` 覆盖「无游标是 NULL 不是 0」「不回退」「同一原生 id 换 Provider 是另一条会话」。
- 决策：`planConversationContinuation` 带游标时**按轮次**裁剪（不按 item key：同构 message 会撞 key）；
  `src/shared/conversation-plan.test.ts` 覆盖「只补增量」「无游标整段」「游标越界为空」，去掉裁剪后前两条变红。
- 读口：daemon op `agent:handoffCursor`（read）；daemon 在建会话服务时注入 `handoffCursor`，
  `conversation-send` 取到的游标直接交给 planner。店库没有的会话答「无游标」。
- 写回：运行终态调用 `terminalHandoffCursor`，把游标推进到该轮的 ordinal，只增不减；没有轮次或原生会话时不写。
- 超预算截断沿用既有 `selectHistory`：按 t3 的优先级保留完整条目，`handoffCoverage` 在交接正文里写明
  selected / omitted，读者据此区分整段与部分。原先另写过一个 `planHandoffDelta` 规划器，接线后确认生产路径
  只用得到既有选择器，已删除，避免留一份没有调用方的实现。
- 未做：没有用真实 Provider 做一次「切 Provider 后只补增量」的端到端演练，所以 F 是**接口级**完成。

## E. 文档纠偏（随代码一起提交）

- P4 设计「t3code 对照」表：加一行指向本文；「outbox 的地位」一行改为「t3 代码已有完整 outbox 与 worker，README 那句已过时」。
- data §4.7、§4.8 与 plan §10：凡是声称已实现但实际没有的（数据保留、谱系的 CI 断言），改成指向本文的对应条目。
- core §2.6：副作用结果的 id 写法以代码为准，或者改代码去符合文档，二者择一并写明。
- P6 各文档开头标注：「暂停，待 V2 对齐完成后按本文更新依赖再恢复」。在本文基础上需要补进 P6 设计的规则：提问只唤醒父会话一次、同级子任务的结果批量送达，以及 DispatchModeLimit。

## F. 增量交接

> 状态（2026-12-04，[W25 报告](handoff/reports/W25.md)）：设计已写入本节；游标列与纯规划器已实现并测试。
> **尚未接线**：运行路径不推进游标，切 Provider 与原生续接失败仍按归档成员集合算交接。见报告第 7 项。

**F1 问题的形状**
- 现状：`prepareConversationHandoff` 的 `missingItems` 由归档与原生会话的成员差算出。Provider 会话一旦消失
  （换 Provider，或原生续接失败），这份「缺什么」就失去了可靠的基准；要么整段重发，要么无法续接。
- 要做：给每个 Provider 会话记录「已同步到哪一轮」，让交接以轮次游标为准，而不是以成员集合为准。

**F2 设计**（参照 t3 `ContextHandoffService.ts` 的 `prepareProviderHandoff` / `prepareForkDelta`）
- 游标落在 `orch_provider_session.synced_through_ordinal`（迁移 V16）。旧行为 NULL：未知不等于 0，
  读到 NULL 时按「无游标」处理，即整段交接，与今天一致。
- 交接范围：`ordinal > 游标` 的可见轮次，按 ordinal 升序。
- 预算：沿用 `handoffBudget` 的记账（不是 tokenizer 输出，也不是账单证据）。**增量必须保序**，所以不再套用
  t3 的「最近优先」选择：从第一轮装不下的地方截断，其余记为 omitted，并在事件里写清覆盖范围。
- 覆盖记录：`handoffCoverageRecord` 产出 `fromOrdinal` / `throughOrdinal` / `selectedTurns` / `omittedTurns` /
  `truncation` / `wholeHistory`，由提交交接的一方写进事件，读者据此区分「整段」与「部分」。
- 游标推进：交接**提交成功之后**才推进到已投递的最后一轮。它描述的是「原生会话真的拿到了什么」，
  不是「我们打算发什么」；提交失败时游标不动。
- 换 Provider、原生续接失败需要新开会话时走同一条路径；无游标即整段。

**F3 测试**
- 已实现：`src/host-runtime/orchestration/handoff-delta.test.ts`
  - 切 Provider 只补增量；
  - 游标推进到最后一条实际携带的轮次；已同步满时不发也不推进；
  - 超预算截断有记录（`truncation: 'budget'` 与 `omittedTurns`）；
  - 无游标时整段交接（`wholeHistory: true`）；
  - 迁移后列存在，旧行读到 NULL。
- 未实现：游标在真实运行路径上的推进与读取（见报告第 7 项「受阻」）。
