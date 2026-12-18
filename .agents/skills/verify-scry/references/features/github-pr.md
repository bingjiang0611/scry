# GitHub Pull Request

## Sub-features

- 读取当前分支 PR 列表/单个 PR；读取失败、列表不完整和空列表分开。
- 创建 PR：选择目标仓库/fork 上游、base/head、标题/正文、draft；同分支禁止创建。
- 审查：按文件看 PR diff，在行上写评论，提交 review。
- 合并：选择 merge/squash/rebase，核对已审 SHA、权限和检查后合并。
- 边界：只读操作不写；无写权限、无检查结果、活动不完整时明确说明；不自动 push。

## How to get to it (user POV)

右侧 `＋` →「源代码管理」，点「查看 / 创建 Pull Request」页签。先点「读取当前分支 PR」；再展开「创建 Pull Request」或打开已有 PR 进行审查/合并。

## 怎么验证

- 单测：`npx vitest run src/main/source-control/github.test.ts src/main/source-control/service.test.ts src/main/source-control/service-evidence.test.ts src/renderer/source-control-workflow.test.ts src/renderer/components/DiffCommitReview.test.tsx`
- 真实操作需本机 `gh` 已登录并连真实 GitHub 时才跑；未授权/未登录时只验证只读失败和边界文案，并写「未验证」。
- 核对副作用：创建后 PR 编号/URL 可从 GitHub 读回；review 出现在 PR 时间线；合并后 PR 状态和远端分支变化；本地不自动 push。
- 先走无写权限、检查结果未取得、列表不完整、同分支尝试；这些不能显示成可合并或空列表。
- 回读 PR 的 activity/checks：没有检查不能推断满足分支规则；历史只前 100 条时标明不完整。

## Gotchas

- 不会向 GitHub 写请求的 fixture 只能证明界面和只读解析，不能证明 PR 已创建/合并。
- 合并必须核对已审 SHA；分支后来有新提交时不能拿旧审查合入。
- 创建 PR 要求源分支已推送；不要暗中自动 push 或夹带工作区改动。
- `gh` 没登录或 token 缺失是明确错误，不是空 PR 列表；用同一账户/仓库验证。
- 实际 PR/Review/Merge 会改外部系统，测试只用专用测试仓库或 mock 边界并标注未验证真实 GitHub。
- 合并前回读 PR 的 head SHA 和审查过的 SHA；变了就停下，不能合并旧审查。
