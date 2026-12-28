# 倒回对话与倒回检查点

## Sub-features

- 从这里倒回对话：作废这一轮及之后未发出的排队消息，把与 Provider 的交接进度退回到该轮之前。
- 倒回到检查点：使用宿主记下的检查点恢复工作树。
- 确认与限制：运行中禁用、没有边界/检查点/不支持/宿主拒绝、结果未知各有状态。
- 文案边界：已生成的对话记录和工作树不被「倒回对话」修改；倒回检查点会覆盖工作树。

## How to get to it (user POV)

在会话的 assistant 轮次上点「从这里倒回对话」，或在对话底部「倒回」区域点「倒回到检查点」。确认弹窗后执行；运行中或 Provider 不支持时按钮显示原因。

## 怎么验证

- 当取消的通知只出现在执行记录中，倒回时按用户选择的对话轮次标记历史，按同一次运行对应的执行序号回退交接进度。用 `rewind-native.test.ts` 验证两者有偏差时仍能保留上一轮。
- 用 `handoff-cursor-folded.test.ts` 核对交接边界。未投递、投递未知、已丢弃或其他 Provider、配置和原生会话的轮次都不能证明当前绑定收到了消息。

- 单测：`npx vitest run src/renderer/rewind-action.test.ts src/renderer/rollback-action.test.ts src/renderer/hooks/useRollbackRun.test.ts src/renderer/rollback-row.test.tsx src/daemon/rewind-native.test.ts src/host-runtime/orchestration/orchestration-g6-rewind.test.ts src/main/providers/codex-rewind.test.ts`
- 真实 App/Provider：`npm run build && node scripts/rewind-provider-smoke.mjs`。它会跑真实 Provider 并消耗额度，只在允许时运行；不得用 fixture 代替真实交接游标验证。
- 倒回对话后核对：后续排队消息确实被作废、交接游标退回、重新发送仍落到同一会话；已生成的 transcript 和工作树仍保留。
- 倒回检查点后核对：工作树文件真的回到检查点内容（读回文件内容，不只看提示），后续修改被覆盖；没有检查点时拒绝而不是假装成功。
- 结果未知时先核对宿主状态；重启/重开后状态一致，不自动重发第二次。

## Gotchas

- 「倒回对话」不等于截断或分叉 Provider 原生历史；写进记录或向用户暗示已截断就是假成功。
- 倒回检查点的结果未知时重复提交可能导致第二次重写；只读核对后再决定，不能盲点重试。
- 运行中不能倒回；等该轮真正结算，不要只看界面没有 spinner。
- Provider 不支持倒回、轮次没有原生边界或没有检查点时是拒绝，不是空操作成功。
- 这两个动作都叫「倒回」但改的是不同东西：一个改队列/交接游标，一个改工作树文件，验证时别混。
- 倒回后重开 App 并再发送一轮，才能证明交接游标真的退回而不是界面隐藏。
- 拒绝和无边界也要各走一次；点击后没有任何变化却报成功是假通过。
