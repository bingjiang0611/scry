# W25 · D1 收尾：渲染层迁移 + 队列身份

依据 [任务单](../tasks/W25-v2-alignment-close.md) 与 [D1 交接](W25-d1-handoff.md)。分支 `exec/W25`，在现有提交上继续，
不 rebase、不 force push、不合并。总报告的结论与已知限制见 [W25](W25.md)。

## 提交

| SHA | 说明 |
|---|---|
| `d48d3a4e` | 宿主给每条插话补 `steerEvidence`（迁移 V18 `queue_steer_evidence`，来源 `queue_steering`/`queue_steer_result`）；删除按钮只在 `pending` 时禁用 |
| `0c4d8b06` | 删掉窗口自己的队列（`sessionPromptQueues`/`enqueuePrompt`/`ComposerQueue`/本地插话载荷），面板改读宿主队列；改写两条渲染用例 |
| `f3fc7dae` | 隐藏 UI fixture 补 `hostQueue`/`restartNote` 桥并扮演宿主派发；`session-model` 的忙时发送断言改成 `dispatchMode: 'queue'`，被丢弃的 entry 永不变成 run |
| `47e3643b` | 队列身份：`queueBehindRunId` 透传、宿主分配的 session key 不再被改写成 provider key、`queued` claim 不写 `active_run_id`、steer 由宿主对齐两种 run id、未知回执按“挂起”上报 |
| `86520cea` | 托管会话（workspace run）也保留 App 声明的 claim mode；未知回执行同时保留状态词与 Provider 自己的说明 |
| `a398bbe4` | iOS：只有宿主真绑定过在飞运行时才 `mode: queue` |

## D1 语义

- “回执未知”是**挂起**，不是拒绝：停止正在跑的运行不清掉这一条，也不把它变成“已发送”。
- 用户删除这一条必须允许。面板只把删除做成不可用的情况是 `pending`（宿主还在等回执）；未知态给的是标题提示
  `不会撤回或重发`，可见、可点。
- 队列是一条**顺序**，不是集合：队头被挂起或持有（`queue_held=1`）时，后面的条目不会越过它派发
  （`sessionQueueBlocksDispatch`）。

## 测试

| 用例 | 覆盖 |
|---|---|
| `orchestration-d1-queue-steer.test.ts`（8） | 停止运行保留未知条目；用户删除成功且面板不禁用；队头挂起时后续条目不越过（FIFO “队列是一个顺序”） |
| `host-queue.test.ts`（9） | `steerEvidence` 写入/释放/编辑后清除，512 上限 |
| `host-queue-panel.test.tsx`（12） | 四态（无/排队/发送中/未知）文案；`pending` 之外删除可用 |
| `p4-2-engine.test.ts`（新增 D1 用例） | 排队 claim 加入在飞运行的会话；queued run 不是 active run |
| `queued-steer-daemon.test.ts` | `outcome: accepted/rejected/unknown/refused` |
| `inner-mtls-dispatch-mode.test.ts` | 设备提交 `mode: queue` 以 `claimMode: 'queued'` 入队 |

负向对照：把 `steerEvidence` 的清除条件改回“停止即清”，`orchestration-d1-queue-steer.test.ts` 两条变红；
把面板删除条件改回 `busy || pending`，`host-queue-panel.test.tsx` 的未知态删除用例变红。

## 验收

| 项 | 结果 | 证据 |
|---|---|---|
| `npm run typecheck` | 通过 | 两个工程均无输出 |
| `npx vitest run src/renderer src/host-runtime/orchestration src/daemon src/main/remote` | 通过 | 2824 passed / 1 skipped（422 文件） |
| 全量 `npx vitest run`（`47e3643b`） | 7019 passed / 1 failed / 6 skipped | 唯一失败 `scripts/side-chat-window-control.test.ts` 5s 超时，单独复跑 2/2 通过；与本改动无关 |
| `session-capability-ui-smoke`（`f3fc7dae`） | 通过 | `sessionModels.queuedContinuation/archive.*` 全 true |
| 开发第二分片 `test:renderer:ui:2`（`a398bbe4`） | 通过 | steer-ui、remote-queue-ui 全 true |
| 开发第一分片 `test:renderer:ui:1` | 部分 | `desktop-remote --conversation-navigation-only` 与 `session-capability` 两条红；在 `d48d3a4e` 建临时 worktree 对照，同错同数值（`promptTop 91.66 / chatTop 103.59`、`window.scry.hostQueue is not a function`），判为既有问题 |
| `--dev-steer-only` | **未通过** | 见下 |

## `--dev-steer-only` 仍未通过（阻塞项）

该门在本轮逐个暴露并修掉了 4 个真实缺陷（都在上表提交里，单测与 DB 证据可查）：

1. 队列提交被写成第二个会话（`native:<digest>`），宿主于是认为该会话空闲、立刻派发；现在按 `queueBehindRunId` 归属。
2. `queued` run 被写成 `orch_p_session.active_run_id`，steer 于是把自己当目标；现在 queued claim 不写 active。
3. steer 用 App 的 trace run id 去查投影的 run（`no_live_run`）；现在宿主自己把两种 id 对齐。
4. 托管会话提交走 `submitIntent`，`mode` 被丢掉 → `session_run_active`；现在 claim mode 一路带到 authority。

剩下一条：会话队头是“回执未知”的挂起条目时，App 的下一条发送仍走**立即**路径（`hostQueue` 正在刷新，深度按 0 算），
宿主把它记成 dispatched，但队列挡住派发，于是永不 bind，`agent:start` 报 `daemon_run_not_bound`，输入框保留草稿，
冒烟等不到清空。DB 证据：该轮 `orch_p_run` 只有 1 条 `dispatched`，`orch_p_queue` 里仍是一条 `unknown` 的队头。

下一步（未做）：把“队头未决则挡住派发”提前到**记录时**——立即声明遇到被挡的队头应落成 `queued`（排在队尾），
而不是先记 dispatched 再卡住；配一条 authority 级用例后重跑该门。