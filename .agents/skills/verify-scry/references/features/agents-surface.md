# Agents 面板与子 Agent

## Sub-features

- Agents 页签：列出当前会话的子 Agent，顶部汇总运行/等待/失联/完成/失败/停止数量；等待和失联来自 Provider 上报，不并入运行中或已完成。
- 每个子 Agent：名称、短 ID、状态和状态来源、工具调用数、开始时间、最近活动；`[prompt redacted]` 等脱敏占位不显示为名称或活动内容。
- 证据来源：状态有真实工具/生命周期证据；没有证据显示未知，不猜。
- 协作入口：会话协作树的 `Agents N` 按钮打开 Agents 面板；树按父/子关系展示，派发成员显示 `taskId` 与 `parentRunId`/`grantId` 证据（存在时），最近动态和其他协作根可跳转。
- 多协作根与线程：面板列出所有进行中/已结束协作根并支持「全部 / 进行中 / 已结束」线程筛选与空态；同一子会话续派合并为一条线程，以最新轮次为主摘要并可展开历史轮次；只看最新轮次，不截断为最近 5 个根。当前根卡片单独展示主会话与任务，子线程按父子缩进并保留跳转。停止前在面板内二次确认，只停止授权线程的当前目标轮次（`runId` 校验），不会停止主会话、历史轮次或其他执行；同会话唤醒轮次发起的委派归入原树，唤醒/停止中任务让根保持活跃且不增加任务数。
- 计数与操作：顶部任务数、协作会话计数与停止按钮来自当前选中树；任务数只算未结束受管任务，停止只停止当前树；没有活动任务时不显示任务数和停止按钮。
- 空态与失败：没有子 Agent 显示空态；协作查询失败时保留已有 roster。

## How to get to it (user POV)

打开一个可能有子 Agent 的托管对话，在右侧工作台点 `＋` 选「Agents」；或点对话里的协作按钮 `Agents N`。点某一行看它的状态来源和最近活动。

## 怎么验证

- 单测：`npx vitest run src/renderer/agent-panel.test.ts src/renderer/collaboration-model.test.ts src/renderer/components/SidebarProjects.collaboration.test.tsx src/renderer/session-messaging-header.test.tsx src/renderer/hooks/useAgentSession.test.ts src/daemon/mcp/agent-caller.test.ts src/daemon/mcp/groups/session.test.ts src/daemon/session-messaging.test.ts`（覆盖活动根与已结束根列表、切换后计数/停止语义，以及唤醒轮次新委派归入同树）
- 渲染单测：`agent-panel.test.ts` 和 `session-messaging-header.test.tsx` 用真实 `AgentsSurface` 组件做 `renderToStaticMarkup`，覆盖运行/等待/失联/未知、脱敏占位、协作树、停止按钮和协作读取失败；`collaboration-model.test.ts` 与 `SidebarProjects.collaboration.test.tsx` 覆盖协作模型和侧栏分组。它们只证明渲染与模型，不证明 daemon 证据链。
- 真实 App：在隔离 test 实例打开有子 Agent 工具调用的会话，核对真实 trace；`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only` 只覆盖统一对话路径，不能替代 Agents 面板和 daemon 证据核验。
- 核对副作用：子 Agent 记录来自真实 trace/归属工具调用；状态、工具计数和最近活动与记录一致，重开仍相同。
- 没有子 Agent 时必须为空态；协作查询失败不能把 roster 清成空。

## Gotchas

- 以前协作查询失败会把 roster 清掉；保留已有信息并显示查询失败，不能显示成没有子 Agent。
- 状态要保留 `statusSource`，running/pending 不能只看名称；工具数只算归属于该子 Agent 的真实 `tool/tool_result` 并去重。
- 不能根据模型回复里的「我创建了子 Agent」猜；没有证据就是未知。
- 渲染单测/静态 HTML 不覆盖 daemon 证据链；不要把渲染结果当真实子 Agent 已运行。
- 活跃根、嵌套子会话和已停止的会话要分别验证，不能都归到主会话。
- 面板里点到的会话要核对 conversation id 属于当前根，不能只看到名称相似。
- 脱敏占位是数据占位，不是名称或提示词；显示安全公开标题或稳定任务后缀，不要尝试从日志/路径反推原文。 核对任务摘要、事件名称、多行失败提示均不回显占位。
- 等待/失联状态只对所属 run 的当前证据生效，旧 run 不能覆盖当前活动轮；同一 run 后续同 Agent 的普通工具活动会清除等待/失联恢复运行，孤立的迟到事件、兄弟 Agent 或根级事件不会；失联和未知在后台任务里既不是运行中也不是已完成。
