# 工作区、分支与 Worktree 准备

## Sub-features

- 工作区选择：本地目录/远端主机位置，已有项目、最近项目和不绑定项目。
- 分支/Worktree 准备：首次发送前选择新建分支或独立 worktree；已有 worktree 按分支名/目录名列表展示；显示准备步骤、进度和细节。
- 三态回执：准备中/已准备/失败或结果未知；失败可取消、重试或清理。
- 会话绑定：准备后的 cwd/worktree 绑定到会话，首条发送只使用该绑定。
- 清理：取消、关闭或失败后清理创建到一半的 worktree/登记，不留下第二个。

## How to get to it (user POV)

在空输入框或项目 `+` 打开新会话，在输入框下方的上下文控件选目录/远端位置和分支/worktree。发送首条消息时显示 `WorktreeSetupCard` 进度；失败后按卡片提示取消或重试。

## 怎么验证

- 单测：`npx vitest run src/main/source-control/workspace-choices.test.ts src/main/source-control/workspace-start.test.ts src/main/source-control/workspace-prepare.test.ts src/main/source-control/workspace-git.test.ts src/main/app-store-worktree.test.ts src/renderer/components/WorkspacePicker.test.tsx src/renderer/components/WorktreeSetupCard.test.tsx`
- 真实 App：`npm run test:workspace:ui`（先 build，再跑 `--dev-unified-conversation-only --workspace-start`）。
- 首次派发后，验收脚本在渲染进程主动放置断点，必须等到命中并保持暂停，再核对同一次运行写入的目录和记录。恢复后核对最终回复和 Provider 调用次数。仅收到调试命令确认不能证明页面已暂停。
- 核对副作用：准备成功后真实创建 worktree 目录/分支，`git worktree list` 和会话 cwd 指向它；重开仍绑定该目录。
- 取消或准备失败后没有遗留 worktree/分支；重试不创建第二份，也不把失败显示成已准备。
- 结果未知时先只读核对准备状态；不能在未知时重新发送或再造一个工作区。
- 分别验证本地目录、远端工作区、已有 worktree（列表标题不再每行重复「之前的 worktree」）、非 Git 目录和带未提交修改的工作区。

## Gotchas

- 准备成功的界面提示不等于真的建好了；要查 Git 记录和目录，再用会话首条发送验证 cwd。
- 结果未知时重复发送会重复创建/绑定；必须走核对，不能靠重试碰运气。
- 取消准备后 Provider 还没启动，不能拿准备前的草稿当已发送。
- 同一会话在运行中不要换工作区；侧聊和来源共用工作区，不能单独切目录。
- 远端工作区路径和本机路径不能混用；本机成功不能代替远端测试。
