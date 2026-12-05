# D1 界面迁移交接

属于 [W25 报告](W25.md)。

状态：**进行中**。宿主侧已就位，renderer 本地队列尚未删除。会话上下文用尽，下一轮在新会话继续。

### 已完成

| 内容 | SHA | 证据 |
|---|---|---|
| 队列回答加 `steerState` / `attachmentCount`（宿主投影） | `f9d87c94` | `src/daemon/local-ops` + `shared/host-queue` + renderer，1498 通过 |
| 面板按宿主队列重写：原 class、四态、unknown 挡后续提示、改回排队/删除、附件不支持插话 | `47194361` | `host-queue-panel.test.tsx` 11/11 |
| 插话走宿主两步 op（hold → 结果），超时/重启出路、宿主自取原文、附件拒绝 | `0da26c1f`、`0f84bc89` | `orchestration-d1-queue-steer.test.ts` 5/5、`queued-steer-daemon.test.ts` 4/4 |
| renderer 出队 effect 删除 | `33d38bff` | renderer 1474 通过 |

### 还没做

1. 删 `sessionPromptQueues` / `queuedPrompts` / `enqueuePrompt` / `ComposerQueue` 与相关 helper；
2. `<ComposerQueue>` 渲染与 `chat-view/types` 的队列 props；
3. 两条 render 用例（`render-tests/session-composer.tsx` 的「渲染运行中输入队列和图片附件」「编辑队列消息时行内动作」）改到宿主队列；
4. `scripts/steer-ui-smoke.mjs` + `src/renderer/components/fixtures/steer.tsx` 改喂 `HostQueueState`，四态断言原样保留；
5. 因此 `--dev-steer-only` 仍红（`terminal-steer-queue-smoke.mjs:42` 等 `.queue-steer`）。

### 耦合关系：为什么删不动

本地队列**不是空脚手架**，它承载两件仍在用的语义：

- `steerEvidenceByMessageId` → 队列行：决定 Steer 按钮可用性、失败理由与「unknown 不可撤销」的显示；
- stop/删除会话时清理「未结算的 Steer 载荷」：stop 不得丢掉 unknown 消息。

宿主队列目前只有 `steerState`（pending/unknown）与 `attachmentCount`，没有「证据详情/理由」，也没有「stop 时保护 unknown 行」的宿主判定。直接删本地状态会丢掉 `steer-ui-smoke` 的 `fullAcceptedEvidence` 与 `manualStopKeepsUncertain` 两态——而四态要求原样保留。

引用清单（`grep -c "sessionPromptQueues|enqueuePrompt|steerEvidenceByMessageId"`）：

| 文件 | 命中 |
|---|---|
| `src/renderer/app-interaction.tsx` | 9 |
| `src/renderer/app-queue-actions.ts` | 9 |
| `src/renderer/app-session-runtime.ts` | 4 |
| `src/renderer/app-state.ts` | 3 |
| `src/renderer/components/render-tests/session-lifecycle.tsx` | 6 |
| `src/renderer/steer.test.ts` | 5 |
| `src/renderer/app-chat-props.ts` | 3 |
| `src/renderer/components/chat-view/ComposerQueue.tsx` | 3 |
| `src/renderer/components/render-tests/pi-profile.tsx` | 3 |
| `src/renderer/components/render-tests/session-composer.tsx` | 3 |
| `src/renderer/app-composer.ts` | 2 |
| `src/renderer/app-model.tsx` | 2 |
| `src/renderer/components/chat-view/Composer.tsx` | 2 |
| `src/renderer/components/render-tests/shared.tsx` | 2 |
| `src/renderer/App.tsx`、`chat-view/types.ts`、`components/fixtures/steer.tsx`、`steer-ui.test.tsx` | 各 1 |

### 前 4 次尝试各自失败在哪

1. 只删 `<ComposerQueue>` 渲染：`render-tests/session-composer.tsx` 两条用例变红（断言 `queue-item is-editing`），未同时改写 → 回滚。
2. 删 `app-state` 的 `sessionPromptQueues` 后按错误逐个修：`app-session-runtime`/`app-session-actions`/`app-queue-actions` 的连带引用（证据回写、stop 清理、本地插话）一起爆开，预算耗尽 → 回滚。
3. 用脚本批量去引用：`app-queue-actions.ts` 被改出语法错误（`for (const queue of .values())`），错误数反增 → 回滚。
4. 再次按「先删渲染、再删状态」推进：同样在第三节列的耦合处超预算 → 回滚。

四轮都没有留下半迁移：分支始终干净，`src/renderer` 1474 全绿。

### 下一轮的设计（按维护者选择 1，不缩范围）

1. 给队列回答加每条**插话证据**：`steerEvidence?: { status, message?, providerTurnId? }`，来源是 `run.queue_steering` / `run.queue_steer_result` 事件（`messageId` 与 `runId` 相同，插话回执按 `runId` 读，面板只做显示缓存，不持有真值）；
2. 宿主判定「stop 时 unknown 行不可删」：`run.stop` 已有 queued 分支，扩展为 unknown-hold 行只能 `clearSteer` 或删除，stop 不清它；面板按该判定禁用删除；
3. 有了这两项，再删本地状态与 `ComposerQueue`、改两条 render 用例、最后迁 `steer-ui-smoke`（四态断言原样保留）；
4. 收尾复跑：`electron-rebuild` → 三分片 + `smoke:electron` → `npm rebuild` → 全量 vitest；只读子 agent 独立评审（A2/A3/B3/D6 重点）。
