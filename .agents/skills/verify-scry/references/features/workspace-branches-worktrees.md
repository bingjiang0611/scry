# 工作区、分支与 Worktree 准备

## Sub-features

- 工作区选择：本地目录/远端主机位置，已有项目、最近项目和不绑定项目。
- 分支/Worktree 准备：首次发送前选择新建分支或独立 worktree；已有 worktree 按分支名/目录名列表展示；显示准备步骤、进度和细节。
- 三态回执：准备中/已准备/失败或结果未知；失败可取消、重试或清理。
- 会话绑定：准备后的 cwd/worktree 绑定到会话，首条发送只使用该绑定。
- 依赖复用默认开启。只在新建 worktree 时检查本地安装或项目缓存。不兼容时给出跳过原因，不运行项目安装脚本。
- 清理：取消、关闭或失败后清理能证明归属且无用户改动的 worktree/登记，不留下第二个。

## How to get to it (user POV)

在空输入框或项目 `+` 打开新会话，在输入框下方的上下文控件选目录/远端位置和分支/worktree。发送首条消息时显示 `WorktreeSetupCard` 进度；失败后按卡片提示取消或重试。

## 怎么验证

- 单测：`npx vitest run src/main/source-control/workspace-choices.test.ts src/main/source-control/workspace-start.test.ts src/main/source-control/workspace-prepare.test.ts src/main/source-control/workspace-git.test.ts src/main/app-store-worktree.test.ts src/renderer/components/WorkspacePicker.test.tsx src/renderer/components/WorktreeSetupCard.test.tsx`
- 真实 App：`npm run test:workspace:ui`（先 build，再跑 `--dev-unified-conversation-only --workspace-start`）。
- 首次派发后，验收脚本在渲染进程主动放置断点，必须等到命中并保持暂停，再核对同一次运行写入的目录和记录。恢复后核对最终回复和 Provider 调用次数。仅收到调试命令确认不能证明页面已暂停。
- 核对副作用：准备成功后真实创建 worktree 目录/分支，`git worktree list` 和会话 cwd 指向它；重开仍绑定该目录。
- `npx vitest run src/main/source-control/workspace-dependencies.test.ts src/main/source-control/dependency-tree.test.ts src/main/source-control/workspace-start-progress.test.ts src/main/remote/desktop-lane-local-workspace.test.ts`。核对首次复制、重启命中、锁变化、缺包、外链、取消、项目设置与清理。
- 真实 App 核对工作区选择器默认勾选，副本包含普通文件和 .asar，修改副本不影响源目录。关闭后新工作树没有依赖目录，重启保留选择，清缓存不改工作树。
- 取消时可安全清理的 worktree/分支应消失。若检出后已有用户改动，保留现场并显示已取消。用 `workspace-abort-cleanup.test.ts` 验证其他工作树在清理前或清理中检出分支时仍保留分支。重启或核查后不能继续原请求。用 `src/renderer/workspace-prepare-receipt.test.ts` 核对首次发送只接受与本次请求一致且已成功的回执。
- 用同一测试验证取消清理最后一刻写入的 Git 忽略文件可从提示目录找回，编辑器重新创建的原路径也不会被清空。
- 用 `workspace-publication.test.ts` 核对复制完成后、准备确认前删除包入口或等长改写文件，工作区应标为未确认，保留现场并停止首次发送。复核未通过时，所有进度事件都不得报告「已复用」。
- 用 `workspace-start-progress.test.ts` 验证在最后的核对进度中改写清单或锁文件，不启动 Provider。卡片保持「正在核对工作区」，只有完成事件可以报告复用成功。
- 用 `dependency-npm.test.ts`、`dependency-pnpm.test.ts` 和 `workspace-dependencies.test.ts` 检查安装记录齐全但声明的入口缺失时跳过，不建缓存。检查常见省略扩展名和目录入口，不执行依赖代码。
- 从快照新建工作树，在 Git 启动前取消时不执行目录或分支清理。用 `workspace-prepare.test.ts` 和 `workspace-abort-cleanup.test.ts` 核对并发创建的同名、同提交分支仍存在。
- 结果未知时先只读核对准备状态；不能在未知时重新发送或再造一个工作区。
- 分别验证本地目录、远端工作区、已有 worktree（列表标题不再每行重复「之前的 worktree」）、非 Git 目录和带未提交修改的工作区。
- 从 linked worktree 项目把仓库主检出选为已有 worktree 目标后，主检出仍是项目，可正常置顶/重命名/移除，且准备日志证明的主检出可直接启动会话（不必先记为项目）；只有真正的 linked worktree 与 Scry 新建目录算工作目录。用 `workspace-prepare.test.ts`、`workspace-runtime.test.ts` 和 `host-process-remote-session-actions.test.ts` 核对旧准备日志、授权、远端项目操作和隐藏路径拒绝。

## Gotchas

- 准备成功的界面提示不等于真的建好了；要查 Git 记录和目录，再用会话首条发送验证 cwd。
- 结果未知时重复发送会重复创建/绑定；必须走核对，不能靠重试碰运气。
- 取消准备后 Provider 还没启动，不能拿准备前的草稿当已发送。
- 同一会话在运行中不要换工作区；侧聊和来源共用工作区，不能单独切目录。
- 远端工作区路径和本机路径不能混用；本机成功不能代替远端测试。
