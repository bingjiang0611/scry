# 项目与侧栏

## Sub-features

- 项目列表：本地项目按最近活动/置顶排序，可折叠；没有项目时显示「选择文件夹」空态。每个会话行统一 52px 两行：第一行标题/草稿，第二行以 Provider 标开头（worktree 后接 branch 标、再是项目名/时间或状态），行内不显示 gutter 状态图标。
- 协作分组：属于同一协作树的会话按真实父子关系折叠到父行下（保留根行位置），显示 Provider 与协作状态和活动任务数；活动子会话按 cwd/Provider/profile 或会话身份自动展开所在组，显式展开收起可切换且不误开同 cwd 其他 Provider 或非活动组；没有匹配关系的行原位显示。
- 项目行操作：hover 出现「新建会话」`+` 和 `···` 菜单；菜单可置顶、重命名、在 Finder 中显示、移除项目。
- 项目搜索：按项目名、路径或会话预览过滤；清空搜索回到全量。
- 失败与降级：`projects.json` 读取失败显示重试，不伪装成空列表；会话索引降级有单独提示。
- 远端项目：与本地项目混排并支持置顶排序，不单独塞在页面尾部；hover 提供 `+` 与 `···`（支持新建会话、置顶、重命名、移除，写回远端主机并多端同步，不显示「在 Finder 中显示」）；托管 worktree 会话按 `projectCwd` 归回源项目，不暴露为独立 UUID 项目。

## How to get to it (user POV)

打开 App 看左侧栏：顶栏左侧圆钮可收起/展开侧栏（`⌘B`/`Ctrl+B`），右侧双联胶囊提供按需滑出搜索与新建会话。点项目整行展开或折叠（收起态显示淡色计数）；hover 项目行右侧 `+` 进入新会话草稿，`···` 管理项目。6 项工具入口收在底部可折叠「工作台」抽屉内，同排右侧为设置图标。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/SidebarProjects.collaboration.test.tsx src/renderer/sidebar-view.test.ts src/renderer/components/RemoteLocation.test.tsx src/renderer/components/WorkspacePicker.test.tsx src/main/bootstrap/project-channels.test.ts src/daemon/host-process-project.test.ts src/daemon/host-process-known-projects.test.ts src/daemon/host-process-remote-session-actions.test.ts`
- 真实 App：用临时 `userData/projects.json` 预置 `[{"cwd":"<临时工作区>","lastOpenedAt":1}]` 启动 test 实例，确认项目出现。
- 点 `+` 后应生成绑定该 cwd 的新会话草稿/首条发送上下文，而不只是切换视图。
- 重命名/移除后关闭再打开或重读 `userData/projects.json`，确认持久化结果确实变化；移除项目后目录和会话历史仍在。
- 读取失败时用损坏或不可读的 `projects.json` 复现，确认出现重试而不是空项目列表。
- 搜索无结果和清空搜索各走一次，确认过滤和恢复行为。

## Gotchas

- 界面立刻消失、磁盘上还在是假通过；重命名和移除要读回持久文件并重启确认。
- 移除项目只移除 Scry 入口，不删目录、Git 仓库或历史，别把目录消失当通过。
- 不要为测试手动点原生文件夹选择器；预置 `projects.json` 并注明未覆盖该入口。
- 排序和折叠同时受置顶、pin 和会话索引影响，只测一个项目容易漏混排或重复行。
- 项目读取失败和「确实没有项目」是两种状态，后者不能拿前者掩盖。
- 侧栏协作分组不能改变无关系行的顺序或隐藏子会话；折叠后的子行仍要可访问，等待/失联状态不能显示成已完成，中断不能显示成已停止。
- 活动子会话必须自动展开且只展开所属组；同 cwd、同 sessionId 的不同 Provider 不能互相误开，显式收起后切换到子会话仍应重新可见，非活动组保持折叠。
