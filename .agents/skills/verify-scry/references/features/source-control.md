# 源代码管理

## Sub-features

- 仓库状态：读取真实 Git 分支、HEAD、上游/tracking、文件列表和未提交改动。
- 文件选择：选择本次要提交的文件；可暂存/取消暂存；保留已有索引选择。
- 提交：确认本次提交范围和消息，真实生成 Git commit。
- 推送/获取：选择 remote 确认推送或 fetch；不改工作区、不自动提交、不强推。
- 操作证据：每次操作记 running/succeeded/failed/unknown；未知操作阻断后续并只读核查。
- 仓库详情与安全：不执行不可信 Git hook，不注入 GIT_* 环境，不泄露 token。

## How to get to it (user POV)

打开会话，右侧 `＋` →「源代码管理」。看分支和改动文件，勾选范围、点「暂存」或「提交改动…」，再按步骤推送或 fetch；点「操作记录」看证据和未知结果。

## 怎么验证

- 单测：`npx vitest run src/renderer/source-control-workflow.test.ts src/renderer/components/DiffCommitReview.test.tsx src/shared/source-control.test.ts src/main/source-control/service.test.ts src/main/source-control/service-evidence.test.ts src/main/source-control/workspace-git.test.ts src/main/source-control/ipc.test.ts`
- 真实 App：`npm run test:source-control:ui`（先 build 再 `--dev-source-control-only`）。fixture 用真实本地 Git 和临时 bare remote，不访问 GitHub。
- 核对副作用：暂存后 `git diff --cached` 真的变化；提交后 `git log`/文件内容变化；推送后远端分支 SHA 更新；fetch 后 tracking 引用更新。
- 刷新/重开仍读到相同仓库状态；未知操作保留为 unknown 并阻断后续，不自动重放。
- 验证危险/不可信 hook 没有运行，索引在只读 diff 后不变，推送不夹带未提交工作区改动。

## Gotchas

- 点按钮出现成功样式不算；查真实 Git 命令结果和远端分支 SHA。
- 读取 Diff 不能修改暂存区；刷新会清掉候选选择，别把旧选择带进提交。
- 推送直接更新所选分支，不强推；不能把「本地提交成功」说成「已推送」。
- `unknown` 不是失败或成功；必须只读核查并人工确认，重放可能重复提交/推送。
- 源码管理 fixture 不请求 GitHub，PR 相关操作要另外验证并区分未测。
