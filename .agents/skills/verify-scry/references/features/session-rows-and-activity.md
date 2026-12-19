# 会话行与侧栏动态

## Sub-features

- 会话行：展示 provider、标题/预览、时间、草稿标记、运行/等待回答/待查看/完成/失败/取消/中断状态。
- 行内操作：置顶、重命名、存档、删除入口在设置里；选中行保留操作按钮。
- 侧栏视图：`项目` 和 `动态` 两个页签；动态按「需要回复 / 进行中 / 待查看 / 已完成」分组。
- 搜索：对会话预览和项目名过滤；动态搜索无结果有单独空态。
- 侧聊子项：侧聊挂在父会话下，也出现在动态里，不作为根会话重复出现。

## How to get to it (user POV)

左侧栏看会话行；点行打开会话。hover 行出现 pin 和存档按钮，`···` 打开对话操作菜单（重命名等）。点「项目」行右侧的圆形动态视图切换按钮（或按 `⌥⌘U` / `Ctrl+Alt+U`）一键切换到按状态分组的动态列表。

## 怎么验证

- 单测：`npx vitest run src/renderer/sidebar-activity.test.ts src/renderer/sidebar-activity-side-chat.test.ts src/renderer/sidebar-run-state.test.ts src/renderer/components/SidebarDrafts.test.tsx src/renderer/components/SidebarLiveRow.test.tsx src/renderer/session-archive-effects.test.ts`
- 渲染夹具：`node scripts/session-capability-ui-smoke.mjs --sidebar-activity-only`。它只证明组件状态和分组映射，不证明主进程落盘。
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-conversation-ownership-only`，再跑 `node scripts/electron-security-smoke.mjs --dev-unified-conversation-only` 覆盖对话管理路径。
- 发送一轮并等它真正结算，确认行进入正确分组；失败、取消、需要回答各准备一次。
- 置顶/重命名/存档后重启或重新读取 `userData` 索引，确认状态持久回来；只改内存树不算通过。
- 草稿存在时关闭再打开，确认「草稿」标记和输入草稿都还在。

## Gotchas

- 侧栏文案只是投影；以前只看「已完成」文字，实际运行还没结算，重开就回退。以 run 终态和持久索引为准。
- 动态分组不能只按预览或时间戳猜；等待回答优先于运行中，终态失败也不能被当成「没有动态」。
- 列表重排时点击可能落到别的行上；用真实指针点击并断言目标会话，不要只调 DOM `.click()`。
- 隐藏 fixture 通过不代表 IPC/持久化正确；开发版和测试实例里的侧栏还要再验。
- 侧聊子项不能重复出现在根列表或根搜索结果里。
