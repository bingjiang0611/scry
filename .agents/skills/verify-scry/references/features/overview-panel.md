# 会话总览

## Sub-features

- 总览页签：当前会话的结论、轮次调用数、token/cost/credit/缓存、时长和工具错误。
- 证据与缺口：显示 exact/estimated/inferred/partial/unavailable 等状态，缺失证据单列。
- 文件足迹：本轮/累计读写文件与错误，能跳到对应调用或 Diff。
- Hooks：列出 hook 命中、执行时长和失败；Provider 未上报命令时不编造。
- 固定/悬浮摘要：PinnedSummary 显示当前轮、等待/回答；和总览共享同一会话事实，不另算一份。

## How to get to it (user POV)

打开任一会话，在右侧工作台点 `＋` 选「总览」；点某项调用或错误跳到对话轮次；点「文件」或 Diff 看对应证据。默认页或最大化后都能看到。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/OverviewPanel.context.test.tsx src/renderer/format-overview-parity.test.ts src/renderer/components/HooksSummary.test.tsx src/renderer/components/TurnTimingDetails.test.tsx src/main/trace-turn-progress.test.ts src/main/trace-archive-projection.test.ts`
- 渲染夹具：`node scripts/session-capability-ui-smoke.mjs --overview-only` 和 `--summary-only`；只证明展示和状态映射。
- 真实 App：发送带工具调用的任务结算后查看总览，再重载/重启读回；核对数字来自 trace 归档、SQLite 和 usage ledger。
- 缺失的 token、cost、duration 必须显示缺失/不可用，不能显示成 0、无风险或已完成。
- 同一条用量只计一次：工具计数、文件足迹、provider 汇总和 turn ledger 对得上；取消/失败轮次也如实结算。

## Gotchas

- 界面显示「0 次工具」可能是 Provider 不提供证据，不是没有调用；两种要分开。
- 只截一张总览图片不能证明数字正确；要回查 trace 事件、归档和 usage 记录。
- 缓存命中率、成本和累计/单轮切换容易混；确认标签和分母后再断言。
- Hooks 没有上报 command 或当前配置匹配不到时不能猜；读取失败保留旧数据时要有失败标记。
- 流式未收敛时总览会变；等 run 结算再比数字，别用中途刷新当最终结果。
- 文件足迹和工具错误要能跳回对应轮次/调用，跳转目标 id 不能串会话。
