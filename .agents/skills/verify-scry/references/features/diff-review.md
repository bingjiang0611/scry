# Diff 与轮次审阅

## Sub-features

- Diff 页签：文件列表（右缘可拖拽调宽，双击恢复）、stacked/分页 diff、增删行、二进制/超长/部分正文处理。
- 范围：工作区 diff、本轮/选定轮次 diff、提交审查（`DiffCommitReview`）、跳转到调用/文件。
- 轮次审查面板：`TurnDiffReviewPanel` 从轮次打开，可按文件和范围看。
- 证据状态：captured、empty、unavailable、timeout、failed 各自显示；空态在正文区居中，说明不归属 Agent。
- 需求按需读取：大 diff 懒加载，切换范围重新采集，外部修改后可刷新。

## How to get to it (user POV)

打开会话，点右侧 `＋` →「Diff」；或在轮次里点「查看 Diff」。顶部切换范围/轮次和文件；失败时看状态说明并刷新/重试。提交前在源代码管理里点「审阅」。

## 怎么验证

- 单测：`npx vitest run src/renderer/hooks/useDiffInspector.test.tsx src/renderer/components/DiffInspector.test.tsx src/renderer/components/TurnDiffReviewPanel.test.tsx src/renderer/components/DiffCommitReview.test.tsx src/renderer/turn-diff.test.ts src/renderer/diff-stack.test.ts src/main/bootstrap/run-diff-scope.test.ts src/main/bootstrap/run-diff-overlap.test.ts`
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`；语法/虚拟滚动检查 `npm run test:pierre:ui`。
- 核对副作用：让 Agent 或手动改临时工作区文件后看 diff；对照实际文件内容和 `git diff`；范围切换时旧证据不冒充新结果。
- 覆盖 not_git、no_head、no_baseline、timeout、部分正文、二进制/超大文件，各自显示正确状态而不是空白或成功。
- 外部修改/刷新后内容更新，刷新失败保留旧内容但标明失败；选中文件和行号不串范围。

## Gotchas

- Diff 只是工作区快照，可能包含用户、终端或其他程序的写入；不能宣称全部由 Agent 产生。
- 把「没有 diff」一律显示成成功是错的：先区分空改动和采集失败/无基线。
- 只看渲染出的 patch 不够；核对实际文件/索引没有被读取 diff 改动。
- 大文件懒加载时选错范围会显示上一个轮次的旧 diff；换范围和切会话后要核对内容。
- 隐藏 fixture 或纯组件测试不覆盖主进程采集；用真实 App 和临时 Git 仓库证明。
- 切到空改动、非 Git 目录和缺失 HEAD，状态不能混成同一种成功。
