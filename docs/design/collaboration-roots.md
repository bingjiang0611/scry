# Agents 面板：多协作根、线程轮次与历史协作

日期：2026-12-28
状态：已实现（renderer + daemon 协作投影）

## 问题

会话协作面板原先只拿到一棵协作树，并且只保留最近 5 个已结束根。同一子会话的多次续派会变成多条成员行，主会话和子任务混在一起；停止整组协作还会停止当前树的所有受管任务，用户无法确认具体影响范围，也看不到历史轮次。

## 目标

1. 所有相关协作根（进行中和已结束）都可发现，不静默截断历史。
2. 同一子会话的多次执行合并为一条线程，一线程只计一次；续派以最新轮次为主摘要，历史轮次可查看。
3. 主会话信息与子任务执行分开显示；筛选、计数和最近动态保持一致。
4. 停止前二次确认，只影响已授权的当前目标轮次，绝不停止主会话、历史轮次或其他执行。
5. 保留子会话跳转、Provider 标识和既有树形父子关系。

## 信息结构

Agents 面板自上而下：

1. **面板标题区**
   - 「会话协作」标题。
   - 有当前树活动线程时显示「N 个任务」和「停止协作」；任务数和顶部停止只覆盖当前选中树的可停止当前轮次；最新轮已经停止/停止中或没有授权时不回退到历史轮次，无活动任务时都不显示。单线程「停止本轮」只对全局最新轮次且已授权的线程显示。
2. **根与主会话**
   - 当前根卡片单独显示主会话标题、任务摘要、状态和 Provider，不与子线程混排。
   - 「其他进行中的协作」列出其余活跃根；「已结束的协作」按实际结束时间倒序列出所有已结束根，不再限制为 5 个。点击任意根切换并钉住，当前根不在列表中重复。线程筛选列表展示所有根的相关线程。
3. **线程筛选**
   - 使用 `Segmented` 提供「全部 / 进行中 / 已结束」，每项显示真实计数。
   - 空状态：进行中为空显示「没有进行中的任务」，并提供「查看已结束任务」入口；全部为空显示空态。
4. **线程列表**
   - 每条线程显示标题、会话名、当前状态、最新轮次任务摘要、派发证据（`taskId` / `parentRunId` / `grantId`）和当前页标记；可按父子线程缩进，保留子会话跳转。
   - 续派线程显示「续派 · 共 N 轮」；展开后列出「当前 · 第 N 轮」与「历史 · 第 N 轮」的任务、状态和时间。
   - 有 `canStop` 的线程显示「停止本轮」，只针对该线程最新轮次。
5. **最近动态**
   - 取筛选后的可见线程中最新 3 条，按当前轮次时间倒序；与线程列表使用同一数据源。

## 线程与轮次数据

- daemon 为每个协作树构建 `threads` 和 `rounds`。线程 ID 由根会话与子会话父链构成，同一子会话的续派追加轮次而不是新建重复线程。
- 聚合多棵协作树时按 `threadId` 合并轮次，按运行序号保留最新证据；`task`/`status`/`at` 取最新一轮作为当前摘要，历史轮次保留在 `rounds` 中。跨根续派保留 `rootIds` 及每轮 `rootId` / `canStop`，顶部计数和停止按选中根匹配，只提交该根授权的当前轮次。
- 根成员单独处理，不出现在 `threads` 列表中；`members` 继续保留兼容字段，并在成员上附带 `rounds`。
- 授权所有权仍来自 daemon 的受管任务证据：普通发送、带 grant 的受管任务、唤醒轮次分别按原有所有权规则判断；查看或普通发送不会获得停止权限。`stopTargets` 只包含当前树中已授权且未进入终态的受管运行。
- 「N 个任务」和根摘要 `pending` 按唯一可停止线程统计，与 `stopTargets` 使用同一集合；同一线程多轮只算一次。
- 停止二次确认会列出受影响线程与当前轮次，并冻结打开时的 `rootId`/`runId` 与操作类型；刷新后单线程确认按全局最新轮次、整树确认按选中根校验，目标变化则禁用确认并要求重新选择。顶部「停止协作」只覆盖当前选中树的授权线程，单线程「停止本轮」只覆盖该线程最新轮次。确认后 renderer 对每个目标调用 `sessionMessagingStopAll(sessionKey, rootId, runId)`。daemon 校验 `runId` 必须属于对应协作树的 `stopTargets`，否则返回 `invalid_target`，不会回退为停止整棵树。

## 数据合同

```ts
interface CollaborationRound {
  runId: string
  status: CollaborationStatus
  at: number
  task: string | null
  rootId?: string
  canStop?: boolean
}

interface CollaborationThread {
  threadId: string
  rootId: string
  rootIds?: readonly string[]
  parentThreadId: string | null
  sessionKey: string
  parentKey: string | null
  title: string | null
  provider: SessionProviderId
  status: CollaborationStatus
  at: number
  task: string | null
  target: CollaborationMember['target']
  rounds: readonly CollaborationRound[]
  canStop: boolean
  stopRunId?: string | null // 当前可停止的受管轮次
  taskId?: string | null
  parentRunId?: string | null
  grantId?: string | null
}

interface SessionCollaboration {
  rootId: string
  members: CollaborationMember[]
  pending: number
  roots: readonly CollaborationRoot[] // 所有活动根 + 所有已结束根
  threads?: readonly CollaborationThread[]
}
```

- `roots` 继续提供所有根摘要，供切换、订阅刷新和状态标签使用，不再截断历史。
- 唤醒 run（同会话、`origin=agent`、无 grant）仍透明遍历，其委派和消息归入原父行上下文；唤醒状态按状态优先级合并，不增加任务数，不进入停止列表。
- 停止中的受管子任务和仍有未终态 steer 目标的根继续标记为活跃。

## 状态与停止规则

| 状态 | 展示 | 筛选 / 计数 | 停止 |
|---|---|---|---|
| 线程最新轮次运行中/排队/待启动 | 主摘要显示最新轮次 | 计入进行中 | 仅能停止最新轮次 |
| 线程最新轮次终态 | 显示最终状态，历史轮次可展开 | 计入已结束 | 不显示停止 |
| 同一线程存在多轮 | 只渲染一条线程；「续派 · 共 N 轮」 | 只计一次 | 只提交最新轮次 `runId` |
| 所有线程已结束，筛选进行中 | 空态 +「查看已结束任务」 | 进行中 0、已结束 N | 无 |
| 主会话 | 根卡片单独展示 | 不计入子线程数 | 不停止 |

- 停止操作在面板内弹出确认弹窗；确认按钮在没有任何授权目标时禁用。确认框文案明确说明主会话和其他执行不受影响。
- 若某个请求失败，renderer 仍会刷新并显示错误，不会把失败报成成功。

## 可访问性、文案与样式

- 筛选使用现有 `Segmented` primitive；停止按钮和轮次切换使用 `Button`；确认弹窗使用 `ModalFrame`。
- 样式只使用现有 token：`--panel`、`--border`、`--r-md`、`--r-sm`、`--space-*`、`--text-sm`、`--font-mono`、`--dim`、`--dim2`。
- 新增可见文案集中在 `src/renderer/constants/session-messaging-copy.ts`（筛选、轮次、空态、停止确认）。
- 隐藏任务文本继续经过 `visibleTitle` 与 `hideFilesystemPaths`，不显示脱敏占位或裸宿主路径。

## 测试与验收

- daemon 单测 `src/daemon/session-messaging.test.ts`：全部历史根/线程不被截断；续派合并为一条线程并只看最新轮次；按 `runId` 只停止授权当前轮，旧轮次返回 `invalid_target`；带 grant 的受管后代保留原根与停止范围。
- renderer 单测 `src/renderer/collaboration-model.test.ts`：线程按 ID 去重合并轮次、最新轮为主、计数与停止目标只含授权当前轮。
- renderer 渲染测试 `src/renderer/session-messaging-header.test.tsx`：筛选计数与空态、最新轮与历史轮展开、停止确认框内容。
- 既有 `SidebarProjects.collaboration.test.tsx`、`session-approval.test.ts`、`hop-chain.test.ts` 保持通过。
- 门禁：相关 vitest、类型检查、`npm run design:audit`、`ui-contract-check.mjs`、`check:app-boundary`、`review-kit auto`。

## 未验证项

- 真实 Electron 窗口中的视觉、窄栏换行和鼠标点击停止流程未在本机通过截图或 CDP 实操验证；当前依据为组件 SSR 渲染、模型/daemon 测试和设计守卫。
- 真实 Provider 端到端续派只通过 daemon 状态投影单测验证，未连接真实 Provider 跑多轮。
