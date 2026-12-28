# 运行中回复与停止

## Sub-features

- 流式回复：按节奏显示 assistant 文本、思考区域和工具卡片；工具状态从运行中到完成/错误。
- 轮次状态：已用时长、等待状态、完成/失败/取消/中断、hooks 和后台任务卡片。
- 停止：发送停止意图，展示请求已发出/未生效/未确认，必要时按窗口升级强制终止。
- 失败恢复：错误留在 transcript 和持久记录里，允许按原输入重试且不重复计数。
- 完成结算：turn archive、usage/ledger、文件足迹和概览在终态一致。

## How to get to it (user POV)

新建或打开会话，输入任务并发送。看执行时间线里的文本、思考和工具卡；运行中点发送按钮位置出现的停止按钮；失败后点重试；收起/展开工具卡查看错误。

## 怎么验证

- 项目先收到任务编号，执行机之后才送到第一份内容时，仍在看的会话应自动接上回复和提问。切走或取消订阅后不得收到旧轮内容。运行 `npx vitest run src/main/run-trace-router.test.ts src/renderer/run-trace-stream-session.test.ts`，核对就绪通知先到和后到两种顺序。

- 单测：`npx vitest run src/renderer/run-stop-status.test.ts src/renderer/streaming/StreamingAnswer.test.ts src/renderer/streaming/reveal.test.tsx src/renderer/completed-turn-flow.test.ts src/renderer/conversation-turn-projection.test.ts src/renderer/components/ChatTurnAssistant.test.tsx src/renderer/components/ThinkingWait.test.ts`
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，覆盖首轮发送、停止和故障后恢复；另跑 `npx vitest run src/main/conversation-service.test.ts src/main/conversation-turn-history.test.ts`。
- 核对副作用：停止请求到达 Provider 进程并真正终止，之后不再出现 token；终态写成 cancelled/stopped/interrupted，重开页面仍能看到。
- 核对会话目录。相同运行、Agent 和原生会话已写入终态时，收尾不能再刷新活动时间或发布重复事件。首写失败时仍补登记，主文件丢失或损坏后应能从独立备份读回原生会话编号与终态。运行 `src/daemon/orchestration-catalog-access.test.ts` 与 `src/main/app-store.test.ts`。
- 失败和取消不能只改界面标签：要同时核对 archive 中该轮记录、ledger/usage 是否收敛、概览是否显示同一终态。
- 重试用同一输入时核对只有一条历史/一次实际执行；未知投递不能靠再点一次来猜成功。

## Gotchas

- 以前发生过「界面没报错」被判通过：实际被杀的那一轮既没有中断提示、恢复后还整轮消失。必须断言中断证据和恢复后记录。
- 合成 ⌘R 没带修饰键导致没重载，也是一次假通过；重载用 `Page.reload` 或比较 `performance.timeOrigin`，别只信按键已发送。
- 流式输出不确定，等可观察终态（`data-tool-status`、归档写入、run 结算），不要固定 sleep。
- 「停止请求已发出」不是「已停止」。Provider 不支持或结果未知时显示未确认，不能显示完成。
- 不要用 mock 直接调用内部 handler 冒充用户发送；隐藏 fixture 也不能替代真实 App/IPC 的落盘核对。
- 失败/取消后的存档与 usage 要一起收敛；只看到 UI 状态变化不算结算。
