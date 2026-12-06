# W25 逐项明细

属于 [W25 报告](W25.md)。

### 1. D1 用户队列以宿主为权威（完成）

改了什么：
- `src/renderer/app-composer.ts`：会话忙时发送改为 `startPrompt(..., { dispatchMode: 'queue' })`，不再 `setQueuedPrompts` 到本地列表。窗口不再持有用户队列。
- `src/daemon/local-ops/host-queue.ts`：新增 `agent:reorderQueuedRun`（`run.queue_reorder`，整份顺序）与 `agent:editQueuedRun`（`run.queue_edit`，替换正文并改写待派发的 outbox 载荷）。
- `src/host-runtime/orchestration/orchestrator-queue.ts`：`decideQueueReorder`、`decideQueueEdit`；`renumberedQueueEvents` 在 `orchestrator-handlers.ts`（队头派发 `:274-283`、取消 `orchestrator-stop.ts:55` 调用它）。
- `src/host-runtime/orchestration/projection-queue.ts`：`run.queue_edited` 更新 `prompt_preview`、`body` 与 `orch_outbox.payload`（同一事务）。
- `src/renderer/components/chat-view/HostQueuePanel.tsx` + `hooks/useHostQueueWrites.ts`：面板的上移/下移/编辑/插话/删除都是宿主写入，写后重读宿主；预填正文来自宿主仍持有的 inline 正文（`shared/host-queue.ts` 的 `promptText`，上限 16 KiB），只有预览时按钮说明原因而不是消失。
- 能力对齐：删除走既有 `run.stop` 的 queued 分支（R11）；插话走运行自身的 steer，只有 `accepted` 才取消队列条目，否则条目留在队列并提示。

测试：
- `src/host-runtime/orchestration/orchestration-d1-queue.test.ts` → 11/11：`D1: dispatching the head renumbers the entries behind it`、`D1: a queued submit on an idle session carries no pending deadline`、`D1: reordering writes the whole order and refuses a stale list`、`D1: editing a queued run replaces the prompt the worker will dispatch`。
- `src/renderer/host-queue-panel.test.tsx` → 8/8（含三项面板动作）。
- 负向对照：
  - 去掉重编号 → `D1: dispatching the head renumbers…` 变红（实测：修前该断言收到 `queuePosition: 2`）。
  - `expiresAt` 改回 `queueDecision === 'queued'` → `D1: a queued submit on an idle session…` 变红（实测：收到 `1700000060000` 而非 `null`）。
  - 调序不接受整份顺序 → `reordering…` 的 `run-ghost` 断言变红。

只读的部分（任务单允许「明确只读」）：iPhone 与桌面远程能排队发送，队列本身在两端是只读展示；调序/改正文/插话只在 Mac App 开放。

### 2. D2 派发模式接进生产（完成）

- `shared/runtime-types.ts`：`AgentStartRequest.dispatchMode`。
- `main/daemon-run-runtime.ts` + `main/daemon-run-transport.ts`：提交帧带 `mode`。
- `main/remote/inner-mtls-dispatch.ts`：设备提交经 `dispatchMessage` 得到 claim mode。
- `daemon/local-endpoint.ts`：插话经 `dispatchMessage('steer', …)`，运行自身的 steer 证据原样返回。
- `main/remote/desktop-client-session.ts`：桌面远程的排队发送发 `mode: 'queue'`；普通发送保持原样不变的帧。
- `host-runtime/orchestration/dispatch-mode.ts`：`DispatchResult` 带回 `receipt` 与 `steer`，调用方不丢回执与证据。

测试：`dispatch-mode.test.ts` 8/8、`inner-mtls-dispatch-mode.test.ts` 3/3、`desktop-client-receipts.test.ts` 13/13（新增「发 mode: queue」「普通发送不带 mode」）、`daemon-run-runtime.test.ts` 18/18（新增两条发送帧断言）。
负向对照：删掉 `dispatchMode` 传递 → `D2: carries the queue mode on the submit frame` 收到无 `mode` 的帧而变红。

### 3. B1 收尾（完成）

- 派发只读 outbox：`remote-dispatcher.ts` 的 `#outboxDetail` 从行载荷取请求；`authority-dispatch.ts` 让**每一次** run start 都把正文写进载荷（原先立即派发不带正文，才迫使 worker 去读台账）。
- 一处有界兼容：本次改动之前写入的行没有正文，它仍读台账，避免升级瞬间丢掉在飞的派发；新行永不走这条。两者都没有时按名失败（`outbox_request_unreadable`），不用猜的提示词执行。
- 台账降为下游镜像：`#pumpOutbox` 里 `markDispatched` 的拒绝不再是否决或伪成功；`#ledgerKnows`/`#ledgerSettledOrDispatched` 删除。
- 改名：`shadow-routing.ts` → `intent-routing.ts`（`parseIntentRouting`）；`shadow-mirror.ts` → `legacy-ledger-mirror.ts`（`LegacyLedgerMirror`），不再在派发链上。
- 删 `legacy.mirror`：`effect-policy.ts` 不再登记；残留行由「未知 kind 置 failed」处理。

测试：`remote-dispatcher.test.ts` 23/23（含「从自身载荷派发一次」「台账拒绝镜像仍派发」「载荷读不出时按名失败」）、`orchestration-a4-unknown-effect.test.ts` 5/5（新增 `fails a leftover legacy.mirror row by name`）、`orchestrator-policy.test.ts` 7/7。
必须保持的：`host-process-orchestration-r2-queued-restart`（SIGKILL 后恰好一次）1/1 通过，断言未改；`p4-2-recovery.test.ts` 3/3 通过。
负向对照：把 `#outboxDetail` 换成返回 `undefined` → 「从自身载荷派发」变红；把 `legacy.mirror` 加回策略表 → A4 新用例变红。

### 4. A2 其余 Provider（完成）

- `ProviderSessionCapabilities.sessionPermissionRules`：claude/qoder = true，codex/opencode/pi/antigravity = false。
- Qoder：`qoder-run-permissions.ts` 记录已接受的精确规则（按实时原生会话 id）；`qoder-launch.ts` 的 `qoderSettings` 把 allow 列表带上；`qoder-run.ts` 启动时按 `request.resume` 取回。
- Codex/OpenCode 的审批提示按该能力决定是否提供「本次会话允许」（没有持久机制时不提供）。Claude 保持原有实现。

测试：`qoder-session-rules.test.ts` 3/3、`session-capabilities.test.ts` 4/4、`src/main/providers` 全套 807/807。
负向对照：去掉 `record` → `records the exact rule against the live session…` 变红；把任一 Provider 声明改成 true → 能力表断言变红。

### 5. 第 7、8、9 条（完成）

- A3：`run.content_gap` 不再是空分支；迁移 V15 加 `content_gap_reason`；`promoteLastRunOutcomeToExact` 遇到 gap 时保留证据但把会话 outcome 记 `inferred` 并写 `omissionReason`。
  测试 `orchestration-a3-terminal.test.ts` 6/6。负向对照：把它们当 `exact` → 新用例变红。
- B3：`orchestration-catalog-access.ts` 的 `appOwnedSessionKey`——带原生 id 的行一律分配 App 自己的 `native:<hash>` key，后续经 `catalog.nativeSessionId` 解析；已有数据不迁移。
  测试 `orchestration-catalog-access.test.ts` 3/3。
- D5：`CheckpointService.hasCheckpoint` + `agent:runCheckpoint`（读）+ 预检；`useRollbackRun` 问宿主，只有本轮自身的原因（missing / already_rolled_back）才当「没有检查点」，其他拒绝保持 `unknown`。
  测试 `checkpoint-recorder.test.ts` 12/12、`local-ops/checkpoints.test.ts` 3/3、`rollback-action.test.ts` 11/11。

### 6. D6 iPhone 详情分页（完成，接口级）

改了什么（`d3149336`）：
- `experiments/remote-g0/swift`：`SubscriptionRequest` 带 `detailCursor`；detail 快照解码宿主的 `nextCursor`；新增 `detailPage`（返回「一页 + 上一页的游标」），读更早的页不再覆盖会话持有的最新页；`relayRunHistoryFirstPage` / `relayRunHistoryDetailPage` 暴露给 App。
- `apps/ios/ScryRemote`：`RemoteRunStore.historyDetailCursor` 保存宿主游标；首屏读取时记下，`loadOlderHistory` 优先按游标翻页，只有宿主没给游标时才回退到归档 offset（`RemoteRunStoreHistoryUpdates.swift`）。宿主无该页时抛 `RemoteHistoryRefusal.detailCursorUnavailable`，窗口保持原样，不编造缺失页。

测试：`swift test` 115/115（新增 `SubscribeHistoryDetailCursorTests`：解码 `nextCursor`、更早页不替换最新页）。`xcodebuild -project apps/ios/ScryRemote.xcodeproj -scheme ScryRemote -sdk iphonesimulator build` → `BUILD SUCCEEDED`。
负向对照：把 `detailCursor` 从请求里去掉 → 解码用例拿不到 `nextCursor`；把 `detailPage` 改回写 `lastDetail` → 「更早页不替换最新页」的断言对不上。
**只到接口级**：没有在真机上验证翻页手感与分页总数一致性。

### 7. F 增量交接（完成，接口级）

设计与实现：
- `V2-alignment.md` 的 F 节（设计先行）。
- 迁移 V16：`orch_provider_session.synced_through_ordinal`；旧行 NULL（未知不等于 0）。
- `provider-session-records.ts`：`recordProviderSessionSynced`（只增不减）、`readProviderSessionSynced`（可按 pool key 或 会话+原生 id+Provider 读）。
- `planConversationContinuation` 接受游标，**按轮次**裁剪。为什么不按 item key：实测同构 message 的 key 会撞，按 key 过滤分不出轮次（先按 key 做的用例在有修复与无修复时都红，因此改成按 turn）。
- daemon 读口 `agent:handoffCursor`（`op: 'handoffCursor'`，read）+ IPC + 路由表 + 矩阵（196 通道）。
- daemon 在建会话服务时注入 `handoffCursor`（`src/daemon/host-process.ts`），`conversation-send.ts` 把游标传给 planner；店库没有的会话答「无游标」。
- 运行终态 `terminalHandoffCursor` 推进游标到该轮 ordinal，只增不减。
- 超预算截断沿用既有 `selectHistory` + `handoffCoverage`（正文里写 selected/omitted）。原先另写的 `planHandoffDelta` 规划器在生产路径上没有调用方，已删除。

测试：
- `src/shared/conversation-plan.test.ts` 3/3：只补增量、无游标整段、游标越界为空。
- `src/host-runtime/orchestration/provider-session-synced.test.ts` 2/2：NULL 不是 0、不回退、同 id 换 Provider 是另一条会话。
- `src/daemon/orchestration-a3-terminal.test.ts` 6/6（新增一条）：终态后游标等于该轮 ordinal。
- 负向对照：去掉按轮次裁剪 → planner 两条用例变红；去掉终态写入 → 新终态用例变红（游标仍为 NULL）。
- 回归：`src/daemon`、`src/main/conversation`、planner 与游标用例共 747 通过；两个 typecheck 与 `main-import-boundary --strict` 通过（可达模块仍 192）。

**只到接口级**：没有用真实 Provider 演练一次「切 Provider 后只补增量」。端到端演练需要真实 Provider 与一次实际切换，未做。

### 8. Qoder 真实 Provider 第二轮复测（受阻：登录）

做了什么：写了 `experiments/remote-g0/qoder-two-turn-check.mjs`，在**临时 HOME** 与**临时 Git 工作区**里用真实
`createRemoteRunBinding` + 真实 `ProviderRegistry` 跑两轮 qoder，打印第二轮首段文字，第二轮为空即判失败。
运行命令：`HOME=<tmp> SCRY_TEMP_HOME=<tmp>/home node --experimental-transform-types --import ./ts-relative-resolve.mjs qoder-two-turn-check.mjs`。

证据（`/tmp/w25-qoder-2turn.log`）：
```
[check] temp HOME=/var/folders/…/tmp.OoSCOrdDU8/home
[check] workspace=/private/var/folders/…/scry-qoder-2turn-n130Dc/ws
[check] ✗ failed: Qoder CLI process exited with code 1
Qoder CLI stderr (last 42 chars, secrets masked):
Not logged in · Please run /login
```
结论：临时 HOME 下 Qoder CLI 没有登录态，第二轮无法开始。按任务单记为**受阻（登录不允许）**，不是「通过」。
本机确有工具与配置（`/Users/bingjiang/.local/bin/qodercli`、`~/.qoder`、`~/.qoder-cli`、`~/.qodersec`），登录态只存在于真实
HOME；要用真实 HOME 跑会消耗真实配额，本次没有权限判断依据，也没有跑。

补记：这台 Node（v24）在 strip-only 模式下不支持参数属性，这些历史 probe 需要用 `--experimental-transform-types` 才起得来；
上面命令已包含该参数，后续复用照抄即可。

### 9. 文档（完成）

- `V2-alignment.md`：新增状态表（逐段）+ F 节。
- `P4-orchestration-plan.md` §10：删掉「谱系尚未实现」，改为谱系已实现并指向 `orchestration-lineage.test.ts` 与 `orchestration-side-chat-lineage.test.ts`。
- `scripts/daemon-ipc-ops.json` 与 IPC 矩阵：用 `node scripts/daemon-ipc-matrix.mjs --write` 重新生成（196 通道），`node scripts/daemon-ipc-matrix.mjs` 报 `up to date`；计数测试同步为 196/121/29。

