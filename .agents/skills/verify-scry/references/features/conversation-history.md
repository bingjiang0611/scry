# 会话历史与旧轮次加载

## Sub-features

- 历史打开：从侧栏项目/动态打开本机会话、托管对话、原生 Provider 历史和归档预览。
- 旧轮次加载：滚动到顶部自动加载更早 turn，显示当前已加载范围；失败后可重试。
- 会话切换与恢复：切换会话保留各自草稿、滚动位置和加载窗口；重开、重启或崩溃后回到同一会话。
- 原生恢复：Provider 原生历史（如 Pi JSONL）可被发现并读回，超大文件不能被废弃分支卡住。
- 固定/悬浮摘要：PinnedSummary 显示当前轮次、等待/回答和总览摘要，不冒充完整记录。

## How to get to it (user POV)

点左侧任一历史会话。把对话滚到最上面加载更早内容；切到另一个会话再切回来；退出并重新打开 App 重进该会话；在长会话里查看顶部固定摘要。

## 怎么验证

- 运行 `npx vitest run src/daemon/project-chat-history.test.ts src/renderer/remote-project-history.test.ts`。跨端项目历史从 `managed_conversation` 读取。每页最多 10 轮，向前传上页 offset，撤回的轮次不再展示。超出预算、结果未知或归档缺失时保留部分证据标记。验证不泄露协调说明、审批参数、内部引用和工具输出。

- `src/daemon/host-process-delegation.test.ts` 中确认委派结果并取消尚未投递的通知。重启后在原对话连续发送，来回切换 Codex 和 Qoder。每次切回只应交接对方新增的提问和回答。取消通知保留在执行记录中，不占用户可见的对话轮次。

- 单测：`npx vitest run src/renderer/conversation-history-paging.test.ts src/renderer/history-autoload.test.ts src/renderer/history-older-batch.test.ts src/renderer/session-history-cache.test.ts src/renderer/conversation-view-restore.test.ts src/renderer/components/PinnedSummary.test.tsx src/main/conversation-history.test.ts src/main/conversation-history-reader.test.ts`
- UI 夹具：`node scripts/history-autoload-ui-smoke.mjs`，检查滚动触发和列表结构；它不等于真实数据库重开。
- 真实 App 原生历史：`npm run build && node scripts/electron-security-smoke.mjs --dev-pi-history-only`，夹具包含真实格式和大于 64 MiB 的 JSONL。
- 重启恢复：构建后运行 `node scripts/session-restore-provider-smoke.mjs`（会消耗真实 Provider 额度，只在获授权时跑）或 `node scripts/renderer-crash-recovery-smoke.mjs`。
- 重建后核对：已加载 turn 数量和顺序、滚动位置、摘要、该会话的 archive/索引都保留；切走再回来不重复、不丢旧轮次。
- 加载失败时显示错误和重试；不能把「还没加载」显示成「对话为空」。
- 用 `src/main/daemon-run-terminal-trace.test.ts` 暂挂归档写入。Provider 已给结果而历史仍不可读时，任务保持收尾中。释放后核对同一次运行的历史和最终消息，用 `daemon-run-runtime-terminal.test.ts` 检查完整快照与增量都先发末批事件、再显示完成。

## Gotchas

- 缓存预览不是权威正文；只看到缓存来自 localStorage/内存就判通过，重启后可能空。
- 自动加载容易因滚动位置或缓存命中重复请求；核对每次请求的游标、最终 turn 数和无重复项。
- 超大会话/废弃分支会让恢复卡住或拖慢；不能只测几十条的小历史。
- 会话切换会复用列表和 ref，旧会话的滚动回调可能作用到新会话；核对切换后不串会话。
- Rotom 原生历史的正文和元信息都要标明 Rotom。归档只写了 `pi_rpc` 时要看所在归档的明确身份，冲突或证据不足不能推断成另一个 Provider。
- 以前用没真正发生的重载证明恢复，结果什么都没重载；先证明页面或进程真的重启，再谈恢复结果。
