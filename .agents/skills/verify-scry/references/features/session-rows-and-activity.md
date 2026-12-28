# 会话行与侧栏动态

## Sub-features

- 会话行：所有视图统一 52px 两行。第一行标题/草稿；第二行先后是 Provider 品牌标、worktree 的 branch 标、主机/相对时间或状态。行内不再显示左侧 gutter 状态图标，状态图标只保留在动态分组标题上；可访问状态仍在 `role=status`/`aria-label`，不显示轮数和「后台命令运行中」「等待回答」可见文案。
- 公开标题：`[prompt redacted]`/`[REDACTED]` 等脱敏占位不进入行标题、菜单 aria-label 或 hover 卡；使用会话公开标题或稳定的任务兜底标题（如 `任务 · 6c5b4a` 或 `任务 · 未命名`）。
- 协作分组：侧栏按协作成员的真实 `parentRowId`/`parentKey` 把子会话折叠到父行下，显示 Provider 名与协作状态（等待中/已失联等）；不匹配或无父级的行保持原位，不丢行、不改变项目顺序。
- 活动分组：未读的完成结果先进「待查看」，用户查看（未读清除）后进入「已完成」；未读的失败、取消、中断结果同样留在「待查看」。
- 行内操作：置顶、重命名、存档、删除入口在设置里；hover/选中时操作区渐变淡出，按钮不占固定盒子。
- 侧栏视图：`项目` 和 `动态` 两个页签，顶部不再显示「动态」标题；动态按「需要回复 / 进行中 / 待查看 / 已完成」分组，组头是可折叠按钮（`aria-expanded`），组内不显示计数。
- 搜索：对会话预览和项目名过滤；动态搜索无结果有单独空态。
- 鼠标停在滚动过的会话列表时，后台通知消失不应挪走指针下的会话。滚动仍然可用，移出列表后恢复正常的列表高度。
- 搜索框仍有焦点、鼠标留在列表底部时，继续输入但命中相同结果，通知到期不能改变原位置。如果筛选后内容已能放下，列表应收回额外空间。
- 侧聊子项：侧聊挂在父会话下，也出现在动态里，不作为根会话重复出现。

## How to get to it (user POV)

左侧栏看会话行；点行打开会话。hover 行出现 pin 和存档按钮，`···` 打开对话操作菜单（重命名等）。点「项目」行右侧的圆形动态视图切换按钮（或按 `⌥⌘U` / `Ctrl+Alt+U`）一键切换到按状态分组的动态列表。

## 怎么验证

- `node scripts/session-capability-ui-smoke.mjs --overlays-only` 在切页动画中打开会话菜单。核对首次定位和随后三帧的位置、尺寸与下方 8 像素间距，同时检查窗口边缘避让、遮罩及键盘焦点。
- 运行 `src/renderer/components/SessionRename.test.tsx` 和 `src/renderer/hooks/overlay-room.test.ts`。会话行横跨整个窗口时，卡片按自身尺寸选择上方或下方。键盘再次聚焦后，即使滚动事件紧接着到达，卡片也应留在原位。

- 协作分组用 `npx vitest run src/renderer/collaboration-model.test.ts src/renderer/components/SidebarProjects.collaboration.test.tsx` 验证。
- 单测：`npx vitest run src/renderer/sidebar-activity.test.ts src/renderer/sidebar-activity-side-chat.test.ts src/renderer/sidebar-run-state.test.ts src/renderer/components/SidebarDrafts.test.tsx src/renderer/components/SidebarLiveRow.test.tsx src/renderer/session-archive-effects.test.ts`
- 渲染夹具：`node scripts/session-capability-ui-smoke.mjs --sidebar-activity-only` 覆盖统一 52px、相对时间使用等宽数字、Provider/branch 顺序、分组标题光球、行无 gutter 图标、未读完成先进待查看、折叠组、FLIP、reduced-motion/forced-colors、搜索与清理。只证明组件状态与分组映射，不证明主进程落盘。
- 动效单测：`npx vitest run src/renderer/motion.test.ts src/renderer/radius-system.test.ts src/renderer/design-system.test.ts src/renderer/components/SidebarLiveRow.test.tsx`。
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-conversation-ownership-only`，再跑 `node scripts/electron-security-smoke.mjs --dev-unified-conversation-only` 覆盖对话管理路径。
- 发送一轮并等它真正结算，确认行进入正确分组；失败、取消、需要回答各准备一次。
- 置顶/重命名/存档后重启或重新读取 `userData` 索引，确认状态持久回来；只改内存树不算通过。
- 草稿存在时关闭再打开，确认「草稿」标记和输入草稿都还在。
- 运行上面的侧栏夹具，确认列表滚到底后移除通知，在原位置单击仍由目标行接收按下、松开和点击。核对当前会话的 ID、目录、Provider、选中状态和焦点。再核对小幅滚动、移出重入、通知再次出现和项目折叠。让焦点留在搜索框、指针停在列表内，用键盘筛选后不应残留多余滚动空间。夹具控制通知的出现和移除，另在测试实例观察正常到期。

## Gotchas

- 侧栏文案只是投影；以前只看「已完成」文字，实际运行还没结算，重开就回退。以 run 终态和持久索引为准。
- 动态分组不能只按预览或时间戳猜；等待回答优先于运行中，终态失败也不能被当成「没有动态」。
- 列表重排时点击可能落到别的行上；用真实指针点击并断言目标会话，不要只调 DOM `.click()`。
- 只量静止时的位置会漏掉菜单滞后一帧的问题。用 `node scripts/session-capability-ui-smoke.mjs --overlays-only` 在切页时打开菜单，核对初始位置和随后三帧的间距。用 `SessionRename.test.tsx` 和 `overlay-room.test.ts` 检查整行聚焦后滚动时卡片不跳动，行离开窗口后卡片关闭。
- 隐藏 fixture 通过不代表 IPC/持久化正确；开发版和测试实例里的侧栏还要再验。
- 侧聊子项不能重复出现在根列表或根搜索结果里。
- 协作折叠不能代替真实关系证据：没有父级/成员匹配的行不能硬塞进主会话；脱敏占位也不能当标题显示。 打开重命名时占位标题留空，输入有效名称后才能保存，取消不写入。
