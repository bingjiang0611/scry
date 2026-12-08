状态：待核验

# W28-C 证据附录

主报告见 [W28-C.md](W28-C.md)。本文件放逐项改动细节、测试与负向对照、真实 Provider 记录和集成检查；主报告只留摘要。

## 逐项细节

### D1 桌面远程忙时排队

**改了什么**

- 宿主队列是唯一权威。忙时发送带 `mode: 'queue'`（`remote-prompt-queue.ts` 在 `enqueue` 时打上），
  `RemoteChatExecution.tsx` 不再把消息压进本地队列。
- 本地 `RemotePromptQueueStore` 只留未发出的草稿：回执到了就丢，回执未知则停住并要求显式继续。
- 远程读宿主队列：`desktopRemote:queue`（按 cwd/provider/agentProfile/externalSessionId 过滤、按 `intentSeq` 排），
  只在宿主 runs 更新时重读。
- 面板写明「只读：要调整队列，请在运行这台会话的 Mac 上操作」。
- 设备提交侧 `desktop-client-session.ts`：只在调用方要求时带 `mode: 'queue'`。

**测试与负向对照**

| 测试 | 断言 | 负向对照 |
|---|---|---|
| `desktop-client-receipts.test.ts` › `sends mode queue when the caller asked to wait behind the live run` | 忙时提交恰好一次并带 `mode: 'queue'`（先于本轮存在） | 去掉 `mode` → 红 |
| 同上 › `keeps a plain send free of a mode field` | 普通发送不带 `mode`（先于本轮存在） | 无条件加 `mode` → 红 |
| `remote-prompt-queue.test.ts` › `sends a held draft in the host queue mode…` | 认领的提交带 `mode: 'queue'` | 去掉 `mode` → 该条与邻居同时红 |
| 同上 › `drops the claimed draft once the host receipts it and keeps the untouched one` | 本地只剩未认领的草稿 | 恢复「认领即等待」 → 红 |
| `dispatch-mode.test.ts` › `queue submits behind the live run` | 宿主侧排队提交插到活动运行之后 | 队列模式退化成立即执行 → 红 |
| `src/renderer/host-queue-panel.test.tsx` › `says the queue is read-only when no actions are wired` | 无 actions 时只显示只读说明 | 改回普通 hint → 红 |

**验证层级**：进程内集成 + 真实 App UI 冒烟（桌面远程分区）；真实设备排队未跑。

### D5 + G6 倒回对话与交接游标

**改了什么**

- 新的宿主写 `run.rewind`（`orchestrator-rewind.ts`）：目标轮次必须已结束；之后的 `settled` → `run.rolled_back`
  （`cause: 'rewind'`），`queued`/`recorded` → `run.cancelled`（`reason: 'rewound'`，即作废排队项与任务），已
  failed/cancelled/interrupted 的不改写；后面还有活动运行则整体拒绝。
- `agent:rewindRun`（`checkpoints.ts`、`agent-runtime-ipc.ts`、`src/preload/index.ts`、`session-lifecycle.ts`；
  IPC 矩阵用 `daemon-ipc-matrix.mjs --write` 重新生成，无手动编辑）。
- 交接游标校正：`handoff-cursor.ts` 的 `correctSessionHandoffCursor` 从投影推导「仍属于这段对话的最大轮次」，
  接受 `discardFromOrdinal` 边界；`checkpoint-service.rewind` 与 `rollback` 在改动后调用它。
- **真实缺陷修复**：App 通道把渲染层参数原样转给 daemon，`checkpoints.ts` 却只接受 `{ runId }`，于是
  `agent:rewindRun` 与 `agent:runCheckpoint` 在真实 daemon 上一律 `invalid_run_id`。`rollbackRun` 本来就发对象。
  改为共用 `src/daemon/local-ops/run-id-argument.ts`。
- 评审后修正（第二次评审的阻塞项）：入口原来放在分支按钮的 `canFork` 块里，而忙时 `onForkTurn` 为 undefined，
  于是入口直接消失、`REWIND_COPY.busy` 永远走不到，打开的确认框也会在变忙时被卸载。现在它是独立的一行，
  只按该轮自己的原生边界（`providerTurnId` / `forkTurnId`）与「已结束」渲染，忙时给出原因。
- 界面：每轮尾部有 `RewindTurnAction` / `RewindRunRow`，只在该轮有原生边界且已结束时出现；确认框写明代价；
  拒绝写原因；回执未知时明确要求先核对、不重试。

**测试与负向对照**

| 测试 | 断言 | 负向对照 |
|---|---|---|
| `checkpoints.test.ts` › `accepts a bare run id on all three ops` | 三个通道都接受 App 真发的裸 id | 恢复只接受对象 → 红（真实 daemon 上就是 `invalid_run_id`） |
| 同上 › `still refuses an id that could name another ref` | `../heads/main`、对象形态的畸形 id、`undefined` 都被拒 | 去掉校验 → 红 |
| `orchestration-g6-rewind.test.ts` › `rolls back the target and cancels the messages queued…` | 目标 `rolled_back`、排队项 `cancelled` | 换事件类型 → 红 |
| 同上 › `refuses while a later run is still live…` | 后面有活动运行 → 拒绝且状态不变 | 去掉 live 检查 → 红 |
| 同上 › `drops the handoff cursor back to the last kept turn` | 倒回后游标 = 保留轮次序号 | 不调用校正 → 红（仍 3） |
| 同上 › `drops the cursor past a later turn that failed on its own` | 后面一轮自失败时游标退到 1 | 去掉 `discardFromOrdinal` → 红（读到 3） |
| 同上 › `corrects the cursor after a file rollback too` | 文件回滚后游标也退到 1 | 不调用校正 → 红 |
| `rewind-action.test.ts`（8 条） | 四种拒绝理由、`rewound` 才算成功、形状不明算 unknown | 去掉判断 → 红 |
| `ChatTurnAssistant.test.tsx` › `shows the entry with the reason instead of dropping it` | 忙时（无 `onForkTurn`）入口仍在并写原因 | **负向对照**：放回 `canFork` 块 → 红 |
| 同上 › `shows nothing for a turn with no native boundary` | 无 `providerTurnId` 时无入口 | 守卫（修复前也过） |
| 同上 › `leaves no empty row when this host cannot serve the op` | 不支持时不渲染空行 | **负向对照**：去掉判断 → 红 |
| 真实 Codex：`scripts/rewind-provider-smoke.mjs` | 见下 | 见同节 |

### G6 第二轮：Provider 原生回退

第一轮只把 App 的记录改成「作废」，Provider 的原生会话仍记得被丢弃的轮次。第二轮按 t3 的两段式补齐：Provider 先真正
回退，成功后才标记丢弃，失败一个轮次都不动。Codex 走 `thread/revert`，其余 Provider 由 `PROVIDER_REWIND_SUPPORT`
声明为不支持、界面不显示入口。被丢弃的轮次保留为审计记录并打标记，Mac 列表、桌面远程、`d6:` 与 iPhone 分页一律
跳过；设备协议新增可选 `discardedAt`。

实现、12 条测试与负向对照、真实 Codex 证据 → [W28-C-g6-native-rewind.md](W28-C-g6-native-rewind.md)

### D6 + G7 分页预算

**改了什么**

- `src/shared/session-history.ts` 的 `HISTORY_PAGE_BUDGET`：第一页 `turns 10 / itemsWithoutTurn 75 / turnItems 500 /
  1 MiB / rawTurns 150`；更早的页 `40 / 150 / 1000 / 2 MiB / 300`。取自 t3 `threadHistoryPaging.ts`。
- **条数按语义套用**：有用户轮的页用 `turnItems`（500 / 1000）作整页上限，`itemsWithoutTurn`（75 / 150）
  只用于没有用户轮的页；**一轮永远不被切开**——装不下就整轮丢更老的一轮，页标 `completeness: 'partial'` 并挪
  `before`，被丢的仍可继续往前读。
- `rawTurns` 真的用于一次读取扫描的行数上限（`subscribe-detail-page.ts`），不被页轮数抵消。Scry 一行一轮，
  它只会宽于页轮数，不会成为瓶颈。
- 设备页字节预算：`desktop-host-reader.ts` 按 1 MiB / 2 MiB 从最老端丢整轮并挪 `before`。

- 游标互通：`subscribe-detail-page.ts` 的 `detailCursorForPage` / `applyServedPageCursor`——`d6:` 游标来自
  **实际服务的这一页**（排他）。两种窗口用两种游标：
  - `d6:<ordinal>`：投影窗口（Mac 自己的 `detail.turns`）；
  - `d6:h<offset>`：宿主历史窗口（`turns` / `remoteHistory`），值是宿主自己服务的那个 offset。

  评审指出并已修：原实现把「投影里小于该序号的轮次数」当历史 offset，而投影只含编排过的运行、历史列表还含原生与
  归档轮次，两份列表长度不同 → 设备会重复或跳过轮次。现在不换算：历史页永远带 `d6:h<offset>`；设备送来
  `d6:<ordinal>` 时宿主不猜，给最新页。
- **帧校验器也要认新游标**（第二次评审的阻塞项）：`subscribe-frame.ts` 只放行 `^d6:\d{1,15}$`，宿主发出的
  `d6:h<offset>` 被答 `invalid_request`——桌面远程与 iPhone 都在第二页失败。现在放行两组形态，非 `detail` 视图仍拒。
- iPhone：`TransportRunTypes.swift` 的 `HistoryPageBudget` 与 `validatedOlder`，`TransportSubscriptionState.swift`
  按位置选预算。

**测试与负向对照**

| 测试 | 断言 | 负向对照 |
|---|---|---|
| `subscribe-detail-page.test.ts` › `第一页 10 轮，更早的页 40 轮…` | 两档预算逐项一致 | 改回单一常量 → 红 |
| 同上 › `更早的页按 2 MiB 切页，比第一页装得多` | 字节预算分档生效 | 同上 |
| 同上 › `continues without repeating or skipping and ends without a cursor` | 连续翻页不重不漏；最后一页没有游标 | 游标改用别的窗口 → 红 |
| `remote-gateway-turns-page-budget.test.ts` › `serves the baseline turn budget…` | 10 轮 × 10 条（>75）仍给 10 轮 | 整页按 75 条 → 红 |
| 同上 › `serves a turn larger than the per-turn budget whole…` | 600 / 1200 条整轮送出 | 恢复按 `turnItems` 切 → 红 |
| 同上 › `continues a history page from the offset it served…` | 投影 20 轮、历史 60 轮时游标是本页 offset（`d6:h0`） | 用投影计数当 offset → 红 |
| 同上 › `never maps a projection cursor onto the history list` | `d6:41` 不换算成 `before: 40`，给最新页；`d6:h40` 才继续 | 恢复换算 → 红 |
| `desktop-host-history-page-budget.test.ts` › `walks past a discarded turn without losing or repeating a served turn` | 12 轮里丢 2 轮，走遍所有页后每个保留轮次正好服务一次 | **负向对照**：游标按已服务轮数累加 → 红（8、9 两轮永远读不到） |
| 同上 › `cuts the device page by the page byte budget…` | 第一页 ≤1 MiB、游标页 ≤2 MiB 且装得更多、`before` 跟着挪 | 去掉字节切页 → 红（搬自 `desktop-host-reader.test.ts`） |
| `session-history-pagination-budget.test.ts`（6 条） | Mac 两档预算、切页不切半轮、翻到最早一条用户消息 | 预算写回本地常量 → 红 |
| `SubscribeHistoryTests.swift` › `HistoryPageBudgetTests`（3 条） | 两档预算与翻到最早一条 | 预算放宽 → 红 |
| `subscribe-frame-detail-cursor.test.ts` › `passes both cursor families through` | `d6:42` 与 `d6:h12` 都放行；`d6:h` / `d6:x12` / `d6:h1e9` 仍拒 | **负向对照**：只放行旧形态 → 红 |
| 同上 › `forwards a history cursor to the subscribe reader` | 帧解析后的 `d6:h12` 真的送到读取器 | **负向对照**：同上 → 红（`seen` 为空） |
| `subscribe-detail.test.ts` › `serves the page below the d6 cursor…` | 带 `d6:h12` 继续，回来的游标仍是 `d6:h12` | 用投影窗口推导 → 红 |

**验证层级**：进程内集成（真实 SQLite 投影 + 真实分页函数）+ Swift 单测；真机 iPhone 未跑。

### 真实 Provider（Codex）倒回验收

`node scripts/rewind-provider-smoke.mjs` 在真实 Codex 上跑通：被丢弃的轮次从 App 与设备分页消失，倒回后让 Provider
复述口令时它写出 `NONE`（不再知道 `ALPHA-7781`），交接游标停在保留轮次。完整记录 → 附录。

### G6 第二轮：Provider 原生回退

第一轮只把 App 的记录改成「作废」，Provider 的原生会话仍记得被丢弃的轮次——下一句话照样会被它拿来回答。第二轮按
t3 的两段式补齐：

**改了什么**

- 两阶段命令：`run.rewind` 带 `native` 边界时只记录请求并排 `provider.thread.rollback` 效果（`run.rewind_requested`）；
  Provider 回退成功后才带 `applied: true` 再走一次命令完成丢弃（`turn.discarded` + `run.rolled_back`/`run.cancelled`）；
  Provider 拒绝时写 `run.rewind_failed`，**一个轮次都不动**，界面照原样显示并给出拒绝原因。
- `src/daemon/rewind-native.ts`：先定位边界（保留轮次的原生 id + 其后轮次数，`/goal` 这类控制轮不计数），再让
  Provider 回退，最后才写标记（会话记录、transcript 归档、交接游标）。顺序就是安全论证：拒绝或传输失败时读者的
  记录与用户的对话完全一致。
- Codex：`thread/turns/list` 倒序分页找保留轮次 → `thread/revert(beforeTurnId)`（t3 同名语义，重试安全）；线程
  没人持有时先 `thread/resume`，运行自己的 client 仍在持有时就在**那个 client** 上执行（`requestOnOwnedThread`）。
- 读者跳过：`visibleConversationTurns`（分页/摘要）、`subscribe-detail-page` 的 SQL、transcript 归档页、
  `session-history` 合并——被丢弃的轮次对 Mac 列表、桌面远程、`d6:` 与 iPhone 分页都不可见。
- 设备协议：`RemoteHistoryTurn.discardedAt` 是新增可选字段（时间戳，不是布尔），旧客户端忽略、不报错；宿主校验
  非法值即拒收整页；Swift 解码并只画 `visibleTurns`。
- 能力表：`PROVIDER_REWIND_SUPPORT` 声明哪些 Provider 有原生回退（本轮只有 Codex）。没有的 Provider 不显示入口，
  而不是只丢 App 的副本。Claude 标 not-run。
- 交接游标：`correctSessionHandoffCursor` 接受 `provider`/`nativeSessionId`，与原生 id 来自同一处
  （该轮的 binding），不再依赖 `orch_p_session.catalog`。
- outbox 效果执行器支持异步答案（`provider.thread.rollback` 是唯一异步的控制效果），租约期间不会被二次领取。

**测试与负向对照**

| 测试 | 断言 | 负向对照 |
|---|---|---|
| `rewind-native.test.ts` › `leaves every turn in place when the Provider refuses` | 拒绝后 `discardedAt` 全空、生命周期不变、无 `turn.discarded` | **负向对照**：把丢弃提到 Provider 调用之前 → 红（2 条） |
| 同上 › `throws and moves nothing when the Provider call fails` | 抛错同样不动任何记录 | 同上 → 红 |
| 同上 › `discards from the chosen turn once the Provider agreed` | 传 `keptTurnId`，之后标记该轮、`rolled_back` | 不传边界 → 红 |
| 同上 › `records the request without queueing an effect this process cannot claim` | 无 dispatcher 时 `inline`，不留无人领取的 outbox 行 | 去掉 `inline` → 红（留行） |
| 同上 › `drops the handoff cursor through the binding` | 会话行无 catalog 时仍把游标退到 1 | 只读 catalog → 红（读到 2） |
| 同上 › `reports a host whose Provider cannot rewind…` | 无 facet → `unsupported`，不动记录 | 假装成功 → 红 |
| `codex-client-pool.test.ts` › `G6: keeps the session alive while a rewind runs on it, then restarts the idle clock` | 回退期间推过空闲时限，进程仍在；回退结束后按空闲窗口释放 | **负向对照**：去掉 `registry.begin` → 红（`idle` 提前触发） |
| `codex-rewind.test.ts`（6 条） | 未加载先 resume；保留轮次已是末尾则不动；无保留轮次按次数回退；legacy 历史拒绝；找不到保留轮次拒绝；轮数不够拒绝 | **负向对照**：去掉 resume → 红（真实 Codex 就是这条）；把「轮数不够」改回 `already` → 红（会丢弃 App 副本） |
| `orchestration-g6-rewind.test.ts` › 6 条 | 同上（命令层） | 见第一轮表 |
| `ConversationView-fork.test.ts` › `offers no entry for a Provider without a native revert` | OpenCode/Claude 无入口 | **负向对照**：把 opencode 改 true → 红 |
| `remote-gateway-turns-page-budget.test.ts` › `carries the discard mark and refuses a malformed one` | 标记随页下发；`-1`/字符串被拒 | 去掉校验 → 红 |
| Swift `HistoryTurnsPageTests` › `testDiscardedTurnKeepsItsSlotAndIsNotShown` | 标记轮占位但不显示；负数被拒 | **负向对照**：`visibleTurns` 返回全部 → 红 |
| Swift 同上 › `testAHostThatPredatesTheDiscardFieldStillDecodes` | 没有该字段的旧宿主回包仍能解码 | 必需字段 → 红（编译/解码失败） |
| `conversation-read.test.ts` › `drops a discarded turn from the page and keeps its neighbours` | 分页只剩保留轮次 | 返回全部 → 红 |

**验证层级**：进程内集成（真实 EventSink + 投影 + 服务）+ **真实 Provider 端到端**（Codex，真实界面入口，见下节）。

### 真实 Provider（Codex）倒回验收

`node scripts/rewind-provider-smoke.mjs`（不在默认门禁，会消耗额度）。临时 HOME（只复制 `~/.codex/auth.json`，
绝不回写）、临时 userData、临时 Git 工作区。结果 `REWIND_SMOKE=passed`：

- 两轮真实 Codex 对话都结算；真实界面入口出现并被点击；确认框文案含「排队消息」与「工作树」；点「确认倒回」
  后该轮显示「已倒回」。
- 宿主侧（daemon 停掉后只读读库）：被丢弃那一轮 `lifecycle = rolled_back`。
- **被丢弃的轮次从 App 读数里消失**：同一会话可见轮次序号为 1 与 3，第 2 轮不再出现。
- **Provider 真的忘了**：倒回后来一轮「如果之前让你记过口令，就把它写进 answer.txt，否则写 NONE」。Providr 自己
  写出 `NONE`（不是 `ALPHA-7781`），说明被丢弃那轮学到的内容不再参与回答。
- 交接游标：`handoffCursor` 答 `{resolved: true, syncedThroughOrdinal: 1}`，`orch_handoff_cursor` 有一行停在 1
  （第一轮的 `resolved: false` 已修）。
- 同一会话下一轮照常结算。

证据：`~/.local/state/scry-handoff-evidence/W28-C/rewind-provider-*.json`（含 `REWIND_SMOKE=passed` 的完整 JSON）。

**限制**：这一轮没有留「未倒回时的正对照」（同一次运行里让 Provider 复述口令应当答 `ALPHA-7781`）。文档里能证明的
是：Provider 自己写了回答、且回答里没有那个口令；不能证明的是它在未倒回时会答出该口令。
