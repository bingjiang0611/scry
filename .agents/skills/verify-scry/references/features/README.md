# Scry 功能地图

Scry 桌面端和宿主能力的按功能区清单，给改功能的人查「去哪里点、跑什么检查、什么算真的通过」。每份小文件都只有 4 节：`Sub-features`、`How to get to it (user POV)`、`怎么验证`、`Gotchas`。

## 开始前

- 用当前代码启动 test 实例：独立 `userData`、临时 HOME 和临时工作区。不要碰用户正在用的实例、真实 `.scry` 或真实凭据。启动命令见 [SKILL.md](../../SKILL.md)。
- 构建已过期、窗口没起来或 Provider/设备不可用时，先写「未验证」，不要用旧构建或 fixture 冒充。
- 既有隐藏 fixture 的通过只覆盖渲染或某个契约；涉及主进程、IPC、落盘、Provider、daemon 或重启时，要再跑真实 App 或对应集成检查。
- 证据标准以 [SKILL.md](../../SKILL.md) 的 Proof bar 为准：真实用户路径、真实数据写入、状态变化、重开/重启回读都算数；截图和界面文字不算全部。

## 怎么算覆盖完

对一个改动，对应小文件列出的入口和状态集合就是覆盖集。至少走受影响路径的成功、取消、错误、空态和持久化；跨会话、快捷键、拖放或布局时加读 [multi-surface-journeys](multi-surface-journeys.md)。

- Mock 只能放在真实外部依赖的边界上；跳过 renderer、IPC、daemon、落盘、Provider 进程或工具路径的 mock 不算证明。
- 走不到的分支要写清阻断原因（账号、系统、权限、无设备或无 Provider），并验证最近的真实路径。
- 功能、入口、验证方式或踩坑变了，就同步改对应小文件；保持 4 节、大白话、约 30–40 行。

## 按区域查

### 会话与侧栏

- [projects-and-sidebar](projects-and-sidebar.md) 覆盖项目主对话、工作线程、项目列表、搜索、折叠、置顶、重命名和移除项目。
- [session-rows-and-activity](session-rows-and-activity.md)：会话行、运行/等待/未读状态、动态分组、后台通知。
- [new-session-and-composer](new-session-and-composer.md)：新建会话、选区、首条发送、输入框、附件、命令、模型和权限控件。
- [live-turn-and-controls](live-turn-and-controls.md)：流式回复、工具卡、思考、停止、失败恢复和重试。
- [conversation-history](conversation-history.md)：历史打开、旧轮次自动加载、切换恢复、滚动和固定摘要。
- [queued-prompts-and-steer](queued-prompts-and-steer.md)：排队消息、steer 转向、排序/编辑/删除、重启恢复。
- [conversation-fork](conversation-fork.md)：对话分叉、分支回执和再次发送。
- [side-chat](side-chat.md)：侧边会话创建、运行、切换、关闭视图、恢复和删除级联。
- [rewind-and-rollback](rewind-and-rollback.md)：从这里倒回对话、运行回退检查点。
- [archive-and-delete](archive-and-delete.md)：存档、恢复、永久删除及数据级联。
- [session-messaging](session-messaging.md)：会话间消息、首批授权、投递回执和失败处理。
- [agents-surface](agents-surface.md)：右侧 Agents 面板里的子 Agent 状态、工具计数和活动。
- [questions-and-approvals](questions-and-approvals.md)：提问、回答、待提交确认、权限与 dock 关注。
- [background-work-and-notices](background-work-and-notices.md)：后台任务面板、后台通知条、服务提示和重启说明。
- [fleet-schedules](fleet-schedules.md)：定时计划的创建/编辑/暂停/恢复/删除、手动运行与历史、通知中心、定时 MCP 通知和 iOS 推送接线状态；验收仅覆盖隔离 smoke 实例的助手正文读回与 MCP 通知，真实机器/Provider/推送未验收。

### 右侧工作台

- [right-surface-workbench](right-surface-workbench.md)：右侧 Surface 的打开、切换、关闭、隐藏、最大化和恢复。
- [overview-panel](overview-panel.md)：会话总览、结论、用量、文件足迹、工具错误和证据缺口。
- [diff-review](diff-review.md)：Diff 面板、范围切换、轮次审查、部分内容和证据状态。
- [workspace-files](workspace-files.md)：文件树、预览/编辑、搜索、引用、外部打开和文件历史。
- [workspace-branches-worktrees](workspace-branches-worktrees.md)：工作区选择、分支切换、worktree 准备和首发绑定。
- [source-control](source-control.md)：Git 暂存区、提交、推送、拉取和操作结果。
- [github-pr](github-pr.md)：GitHub PR 列表、创建、审查和合并。
- [terminal](terminal.md)：终端面板、Shell 会话、历史、录制和证据状态。
- [artifacts](artifacts.md)：Artifacts 预览、快照版本、发布、反馈和删除级联。
- [open-artifacts](open-artifacts.md)：可编辑作品（设计稿、文档、幻灯片）、自动保存和项目文件。
- [dingtalk-sidebar](dingtalk-sidebar.md)：右侧工作台「阿里钉」只读页签、引用和 Agent 读工具。

### 设置与集成

- [settings-and-background-service](settings-and-background-service.md)：外观主题、已存档入口、后台服务启停、登录启动和用量限额自动继续。
- [skills-mcp-and-trust](skills-mcp-and-trust.md)：Skills/MCP 清单、MCP 运行依赖、信任指纹、测试和重新认证。
- [meta-prompts](meta-prompts.md)：Meta Prompts 列表、复制和读取状态。
- [providers-models-permissions](providers-models-permissions.md)：Provider 选择、CLI 检测、模型/推理强度、权限模式和 Provider 差异。

### 观测与跨机

- [analytics](analytics.md)：分析页的性能与成本标签、用量汇总和 credit 去重。
- [quota](quota.md)：Agent 额度页、来源/时间、剩余量和不可用状态。
- [machines](machines.md)：机器页的本机资源、执行目标、已配对设备和刷新。
- [remote-access](remote-access.md)：远程访问、SSH 主机、手机配对、已授权设备和监听状态。
- [remote-sessions](remote-sessions.md)：远端桌面/会话读取、远程发送、队列、停止、恢复和工作台。
- [multi-surface-journeys](multi-surface-journeys.md)：跨会话、快捷键、拖放、重启和布局的联合路径。

## 每份文件的约定

每份文件只有一个 H1 和这四个 H2，顺序不变：

1. `## Sub-features`
2. `## How to get to it (user POV)`
3. `## 怎么验证`
4. `## Gotchas`

`Sub-features` 用产品里的统一叫法；`How to get to it (user POV)` 写用户真实点击入口；`怎么验证` 写能跑的检查或必须看到的副作用；`Gotchas` 记录以前假通过的位置和最容易踩的坑。全图走查时从本页顶部走到末尾，最后读 `multi-surface-journeys.md`。
