# 右侧工作台

## Sub-features

- Surface 页签：总览、文件、Diff、源代码管理、终端、Agents、Artifacts，以及多个侧边会话页签。
- 打开/切换/关闭：`＋` 菜单打开新 Surface；点页签切换；点 `×` 关闭工具或侧聊视图。
- 布局：隐藏/显示、最大化/恢复、每个会话保留自己的打开列表和当前页签。
- 空工作台：没有打开任何 Surface 时显示选择卡片，而不是空白面板。
- 持久化：每个会话的 tab、显示状态和侧聊页签恢复；最多保留 8 个侧聊页签。

## How to get to it (user POV)

打开会话看右侧工作区。点顶部 `＋` 添加 Surface；点页签切换；点页签 `×` 关闭；右上角按钮最大化/恢复或隐藏；点左/主区入口重新显示右侧工作区。

## 怎么验证

- 单测：`npx vitest run src/renderer/right-surface.test.ts src/renderer/right-surface-tabs.test.ts src/renderer/hooks/useSessionRightSurfaces.test.ts src/renderer/components/RightSurfacePanel.side-chat.test.tsx`
- UI 夹具：`node scripts/session-capability-ui-smoke.mjs --structure-only`、`node scripts/desktop-remote-ui-smoke.mjs --structure-only`；它们只覆盖渲染和导航结构。
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，或 test 实例里手动开合多个 Surface。
- 核对副作用：切到另一会话再切回、重载/重启后，打开列表、当前页签、显示和最大化状态与持久存储一致。
- 关闭工具/侧聊页签后对应运行不能被停止；关闭的文件/侧聊视图不应删除记录。
- 隐藏再显示、最大化再恢复、关到空工作台都要各走一次。

## Gotchas

- 关闭侧聊页签只是关视图，不会停止或删除子会话；别用运行停止证明页签关闭。
- 关闭最后一个页签应回到选择器，不是白屏；不要把「没打开」显示成加载失败。
- 会话切换时布局状态容易串到另一个会话；重开时必须按会话 id 回读。
- 隐藏工作区不等于卸载运行中的终端/侧聊；别把面板卸载造成的停止当正常。
- 隐藏 fixture 不经过真实布局存储；持久化结论要用重启后的 App 读回。
