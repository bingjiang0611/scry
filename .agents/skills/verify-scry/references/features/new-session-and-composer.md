# 新建会话与输入框

## Sub-features

- 新建会话：空工作区空态、项目行 `+`、已绑定项目的新会话；首条发送建立 managed conversation。
- 输入框：`描述任务` 文本域、草稿恢复、发送快捷键、图片粘贴/附件、历史提示；异常与恢复提示统一外置到输入框上方 `ComposerAttention`，宿主队列/本机待交付/重启恢复统一收进可折叠 `ComposerTray` 并支持行内编辑不覆盖主草稿；常态运行状态在当前轮末尾展示，工具栏在有草稿时并排保留独立停止与显式排队按钮。
- 未知投递历史回执：仅宿主明确记录该条 unknown 时，原文与图片移到独立持久回执，不填入/覆盖新草稿、不阻塞发送；可查看原文图片，明确勾选风险后作为新消息重发或移除，新消息后保留旧回执，迟到 accepted 清理对应回执。
- 上下文控件：工作目录/执行位置、Provider/Agent（含扫描加载态与菜单内版本建议）、模型和推理强度、权限模式、worktree 和分支选择（纯环境胶囊，不挂状态段落）。
- Slash 命令：按当前 Provider/主机读取命令清单，支持刷新、加载失败和空清单。
- 缺失 CLI 或发送失败时保留草稿和附件，不走假成功。

## How to get to it (user POV)

没有选中会话时输入框以双行圆角卡居中展示，上方同一行选执行位置、工作区和分支；进入对话后底置收缩为单行胶囊（多行/贴图/窄栏自动展开），运行中空草稿时右圆钮可一键停止。在输入框底部选 Agent（管理入口在菜单底部）、模型/Effort 和权限；粘贴图片或输入 `/` 看命令；按发送键提交。

## 怎么验证

- 在同一项目分别通过项目名和 `+` 输入两份草稿，先发送普通会话，再回主对话。确认草稿、附件和目标没有串用。切换为不支持分派的 Agent、关闭会话间消息、切换项目后返回，分别核对提示与真实派发情况。

- 单测：`npx vitest run src/renderer/composer-pending.test.ts src/renderer/composer-pending-preparation.test.ts src/renderer/composer-drafts.test.ts src/renderer/conversation-queue-steer.test.ts src/renderer/components/PendingSubmissionDialog.test.tsx src/renderer/components/render.test.tsx --maxWorkers 1`（另含 managed-first-send、focus、workspace-drafts、Pickers）
- UI 夹具：`node scripts/model-picker-ui-smoke.mjs`、`npm run test:provider-menu:ui`。它们使用受控 provider 清单，不能证明真实 CLI 发现。
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only --workspace-start`；发送与附件路径看 `npm run test:conversation:ipc:prebuilt`。
- 首条发送后核对副作用：conversation id 已建立并出现在重开后的列表，用户消息已写入 archive/ledger，Provider 收到所选模型/权限参数，工作区已绑定。
- 刷新/重开页面后草稿、附件和选中的 provider/model 应一致；写盘失败时草稿仍在且不显示已发送。
- 发送过程中和会话首屏读取中不应闪过"发送结果待核对"或"正在读取对话"的黄色警告；只有 IPC 丢回复、宿主 pending 或 absent 的未收敛回执继续阻塞，宿主明确 unknown 才转为独立历史回执。
- 历史回执与新手稿并存时：发送仍可用、新文字与图片不被覆盖；重开仍能读回回执与新手稿；勾选风险前重发按钮禁用。
- 分别走发送成功、缺失 CLI、发送被拒绝、队列中、创建中，以及 slash 命令加载失败和空清单。

## Gotchas

- 只看输入框清空或 optimistic 气泡是假通过；必须查到持久化的用户消息、conversation 行和发送回执。
- 发送按钮变绿不代表首条发送完成；创建/失败重试不能重复创建对话或多调一次 Provider。
- 隐藏 fixture 的 provider 列表是合成数据，别把它当成本机 CLI 已安装或已登录。
- 缺少 CLI 时仍要保留草稿和附件；把草稿清掉或吞掉错误都是回归。
- 原生文件夹选择框未覆盖时写清楚，用预置项目和临时目录验证其余路径。
