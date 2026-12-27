# 工作区文件面板

## Sub-features

- 文件树：浏览、筛选已加载文件、折叠目录、刷新、错误态和文件操作菜单。
- 读取与预览：文本/Markdown/图片/二进制预览，返回文件树，文件加载失败有重试。
- 编辑与保存：可编辑文件的未保存标记、放弃修改确认、保存到真实工作区文件。
- 引用与打开：把文件加入输入框引用、添加到 Artifacts、使用系统默认应用打开。
- 文件历史：查看文件变化/历史并核对来源（`--dev-file-history-only` 路径）。

## How to get to it (user POV)

打开已绑定项目的会话，在右侧 `＋` →「文件」。点文件查看，点 `＋` 新建；编辑后保存；右键或菜单可外部打开/添加引用；点历史图标看文件历史。

## 怎么验证

- Markdown 预览跑 `npx vitest run src/renderer/components/MarkdownLayout.test.tsx`。在 420px 面板里检查标题与下文的距离、短表完整显示、宽表独立滚动，以及文件链接的选择、复制和打开。
- 单测：`npx vitest run src/renderer/workspace-tree.test.ts src/renderer/workspace-links.test.ts src/renderer/workspace-drafts.test.ts src/renderer/components/WorkspacePicker.test.tsx src/main/bootstrap/workspace-start.test.ts src/main/bootstrap/workspace-daemon.test.ts`
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-files-only`；文件历史跑 `node scripts/electron-security-smoke.mjs --dev-file-history-only`。
- 核对副作用：打开文件读到真实内容；编辑保存后用磁盘读回确认内容，重开/刷新仍一致。
- 新建、重命名、删除/移到废纸篓后看真实文件系统结果；取消/放弃修改不能写盘。
- 尝试 `../`、符号链接逃逸、用户目录外路径和文件类型边界，确认 main 重新校验并拒绝。
- 引用只增加到草稿上下文，不能复制成另一份文件；外部打开走系统默认应用，不在 App 内执行。

## Gotchas

- 内存里文件树变化或编辑器文本变了都不算保存；必须读磁盘并重开验证。
- 用户目录文件预览默认允许，但 main 仍要校验 canonical path、containment 和类型；不要放宽边界换测试通过。
- 用户点击的文件链接可以指到 home 外，但只签发单个 canonical 文件的只读引用，不是任意路径授权。
- 有未保存修改时切换/关闭要弹放弃确认；直接丢掉用户编辑是回归。
- 文件历史、终端录制和预览里可能含敏感原文；不把截图/日志带进仓库。
