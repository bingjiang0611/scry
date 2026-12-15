# P3 附录 · IPC 路由矩阵：工作区文件与选择（生成文件）

本文件由 `node scripts/daemon-ipc-matrix.mjs --write` 从源码生成，`scripts/daemon-ipc-matrix.test.ts` 在漂移时失败。不要手动编辑；改 `scripts/daemon-ipc-routing-workspace.json` 后重新生成。判定规则与其余 channel 见 [P3-ipc-matrix](P3-ipc-matrix.md)。

| channel | 去向 | op(method) | 用户路径 | 差异与分工 | 依据 |
|---|---|---|---|---|---|
| `workspace:openExternal` | main | `—` | — | daemon:projectStore（listProjects + recentFolders） | daemon 没有 shell：留在 App，仍按窗口工作区授权；跨项目回退的已知项目列表向 daemon 取 |
| `workspace:openKnownExternal` | main | `—` | — | daemon:workspaceSelection:setCwd（每次问 daemon） | main 的只读引用表 |
| `workspace:readKnown` | main | `—` | — | daemon:workspaceSelection:setCwd（每次问 daemon） | main 的只读引用表 |
| `workspace:readPageKnown` | main | `—` | — | daemon:workspaceSelection:setCwd（每次问 daemon） | main 的只读引用表 |
| `workspace:resolveFile` | main | `—` | — | daemon:workspaceSelection:setCwd（每次问 daemon） | main 签发只读引用 |
| `workspace:trash` | main | `—` | — | — | daemon 没有 shell：留在 App，按窗口工作区授权后交给系统废纸篓 |
| `workspaceSelection:cancelStart` | new-op | `workspaceSelection:cancelStart` | navigation | — | 取消进行中的 worktree 创建并按宿主边界清理 |
| `workspaceSelection:inspectStart` | new-op | `workspaceSelection:inspectStart` | navigation | — | 准备工作区前检查仓库 |
| `workspaceSelection:prepare` | new-op | `workspaceSelection:prepare` | navigation | — | 首轮新建会话发送前按既有幂等账本准备目标工作区 |
| `workspaceSelection:read` | new-op | `workspaceSelection:read` | navigation | — | worktree 选择读取 git 状态 |
| `workspaceSelection:validateBranch` | new-op | `workspaceSelection:validateBranch` | navigation | — | 校验新分支名 |
