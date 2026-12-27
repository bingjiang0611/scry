# 提问、权限与待提交确认

## Sub-features

- 提问卡：单题/多题、多选、自定义答案、Pi questionnaire 分组显示；切回正在等回答的会话时恢复原题，不需要再发一条消息。
- 回答：选择选项或填自定义内容，提交到当前运行；取消/关闭不假装已回答。
- 待提交确认：`PendingSubmissionDialog` 显示待发送原文和图片，可继续或放弃。
- 权限询问：Provider 权限提示、Pi 权限确认；等待回答会阻止发送。
- Dock 关注：运行需要用户回答/关注时请求 dock attention；只有真正聚焦的原生窗口才清除。

## How to get to it (user POV)

运行中需要你回答时，对话流出现提问卡或弹窗；选完点提交。需要确认待提交内容时出现确认对话框。切到别的 App 时 dock 图标提示；回到并聚焦 Scry 窗口后清除。

## 怎么验证

- `src/daemon/host-process-delegation.test.ts` 用临时宿主和真实回环 MCP 触发子任务的提问及审批。父运行能看到阻塞但不能代答。核对用户订阅、连续两次作答、重复答复、停止时关闭审批、待答数归零和回放一致性。
- 写入问题失败时，运行不能继续等候一条用户看不到的提问。答复内外的运行编号必须一致。用 `remote-interaction-broker.test.ts` 检查错配、重复提问和已取消请求。
- 同一运行和问题编号只有全部请求内容相同时才共享答复。换命令后重用编号会被拒绝，副等待者取消不会关闭原问题。原问题仍可见，用户答复后只记录一次。
- 问题已答或已取消后，本次运行不能用原编号再次提问。设备重试旧答复只能得到原回执，不能授权另一个操作。其他运行可以使用相同问题编号。
- 删除并重新受理同一委派时，运行和问题编号可能相同。用 `orchestration-authority-delegation.test.ts` 核对跨代回执会被拒绝，当前问题仍等待本次答复。

- 单测：`npx vitest run src/renderer/components/AskUserQuestionDialog.test.tsx src/renderer/components/PendingSubmissionDialog.test.tsx src/renderer/dock-badge-permission.test.ts src/main/dock-badge-conversation.test.ts src/main/remote/host-controller-question-shadow.test.ts src/daemon/mcp/session-approval.test.ts src/renderer/components/termination-notice.test.tsx`
- Daemon 回归：`npx vitest run src/main/daemon-run-questions.test.ts src/main/daemon-run-trace-read.test.ts src/daemon/host-process-questions.test.ts`。核对首次快照能更新更早的订阅状态、读取期间确认关闭的问题不会被迟到的快照恢复、跨块图片不会挡住运行快照。
- UI 夹具：`node scripts/session-capability-ui-smoke.mjs --overlays-only`、`node scripts/session-capability-ui-smoke.mjs --pi-permission-only`；只覆盖组件。
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-question-only --foreground`。没有 `--foreground` 的设计就是拒绝，不能绕过。
- 核对副作用：回答进入 run/记录，运行从等待变为继续或终态；重开仍能读到回答；取消不写入成功答案。
- Dock：后台激活或合成事件不能清除，只有真实聚焦的原生窗口清除。

## Gotchas

- 只看界面里的「已提交」不算；要查到回答送达运行和持久记录。
- 每个题未答完时不能提交；自定义「其他」和禁用自定义的题目要分别测。
- 待提交结果未知时保留原文/图片，不能自动重发或另开一份。
- Dock badge 测试必须带真实前景焦点；关闭 focus 开关来让测试变绿等于绕过验收。
- 隐藏 fixture 不经过主进程通知链，不要用它证明 dock badge 或 Provider 权限。
- 多题回答要保持题目顺序和每个自定义答案；漏题时不能提交成功。
