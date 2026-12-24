# P3 附录 · IPC channel 路由矩阵（生成文件）

勿手改。路由变更后运行 `node scripts/daemon-ipc-matrix.mjs --write`，由 `scripts/daemon-ipc-matrix.test.ts` 校验。

- 生产特权 IPC channel：237 个（`src/main/**` 的 `handleTrusted` 注册，含按表展开项，排除测试）
- main 95，split 8，forward 23，new-op 111
- 新增 op 的请求、响应、授权与调用方范围见 [P3-ipc-ops](P3-ipc-ops.md)；设计正文见 [P3 §13](P3-batch4-design.md)
- 统一对话（`conversation:*`，共 20 行）见 [P3-ipc-matrix-conversation](P3-ipc-matrix-conversation.md)
- 桌面远程客户端（`desktopRemote:*`，共 35 行）见 [P3-ipc-matrix-client](P3-ipc-matrix-client.md)
- 工作台行（`desktopWorkbench` 转发的 workspace / sourceControl，与 App 终端 op `terminal`，共 31 行）见 [P3-ipc-matrix-workbench](P3-ipc-matrix-workbench.md)
- 跨会话消息（`sessionMessaging:*`，共 5 行）见 [P3-ipc-matrix-session-messaging](P3-ipc-matrix-session-messaging.md)
- 工作区文件与选择（`workspace:*` / `workspaceSelection:*`，共 11 行）见 [P3-ipc-matrix-workspace](P3-ipc-matrix-workspace.md)

## 判定规则

| 去向 | 含义 |
|---|---|
| `main` | 窗口、菜单、原生对话框、剪贴板、本机只读文件引用，以及连接别的宿主的 `DesktopRemoteClient`。 |
| `forward` | 能力已在 daemon 里且有现成协议 op；迁移只做转发与 envelope 转换。 |
| `new-op` | 能力在 daemon 侧已存在或必须存在，但设备协议里还没有对应 op。 |
| `split` | 一半留 main 一半走 daemon：原生选择框只能窗口做，落盘的是 daemon 的授权输入。 |

`forward` 沿用该 op 现有鉴权，但语义不一定等价，逐行见「差异与分工」。`new-op` 与 `split` 的 op 按 [P3-ipc-ops](P3-ipc-ops.md) 实现，调用方范围由 `scopes` 决定（默认只有 `local`），都不因「本机」放宽。

## 矩阵

「差异与分工」列：`forward` 写与设备协议的语义差异（等价也要写），`split` 写 main 侧做什么，`main` 写它依赖的 daemon 数据来源。

| channel | 去向 | op(method) | 用户路径 | 差异与分工 | 依据 |
|---|---|---|---|---|---|
| `agent:activeBackgroundWork` | new-op | `backgroundWork:activeBackgroundWork` | controls | — | Pi 保活会话的后台工作只在 daemon 进程里，renderer 重载后从这里补读 |
| `agent:activeRun` | main | `—` | — | — | 按窗口焦点读取 main 持有的 daemon 订阅投影 |
| `agent:activeRuns` | main | `—` | — | — | 直接读取 main 持有的 daemon 订阅投影 |
| `agent:addPiProfile` | split | `piProfile:addPiProfile` | providers | main: 启动器文件选择框与握手失败提示留在 main；daemon 解析启动器、在已知项目目录里做 Pi RPC 握手并写入 profile | Provider 配置随 adapter 一起迁移 |
| `agent:adoptActiveRun` | new-op | `runControl:adoptActiveRun` | controls | — | run 登记表在 daemon |
| `agent:answerQuestion` | forward | `answerQuestion` | — | 等价 | 待答问题在 daemon |
| `agent:billingState` | new-op | `billing:billingState` | analytics | — | 计费账本在 daemon 持有的 scry.db 里 |
| `agent:cancelMcpSnapshot` | new-op | `mcp:cancelMcpSnapshot` | providers | — | 实时检测在 daemon 进程内登记，取消必须到同一进程；走 control lane，不排在被取消的 long 请求之后 |
| `agent:catalogHealth` | new-op | `sessionStore:catalogHealth` | navigation | — | 会话账本在 daemon |
| `agent:chooseFolder` | split | `workspaceSelection:chooseFolder` | navigation | main: 原生目录选择框与窗口的当前工作区（同 agent:setCwd）留在 main；daemon 只收选择框给出的路径，校验 canonical 目录并 rememberProject，App 在 daemon 回答后再选中该目录 | 选择框与持久化分开 |
| `agent:clipboardImage` | main | `—` | — | — | 剪贴板 |
| `agent:continueAfterRestart` | new-op | `restartNote:continueAfterRestart` | controls | — | C4 显式继续由宿主提交并驱动派发；提示只能被消耗一次 |
| `agent:deleteArchivedSessions` | new-op | `sessionPurge:deleteArchivedSessions` | navigation | — | 批量删除要重放既有 preview/指纹语义 |
| `agent:deleteSession` | new-op | `sessionLifecycle:deleteSession` | navigation | — | App 语义：空 cwd 会话、确认后可删未存档会话、确认框在 App；设备的 sessionAction/sessionDelete 规则不同，不复用 |
| `agent:detect` | new-op | `providerCatalog:detect` | providers | — | 本机要安装路径、版本与兼容判定；远程设备的 providers 元数据不变 |
| `agent:detectFast` | new-op | `providerCatalog:detectFast` | providers | — | 快探测只给本机 |
| `agent:editQueuedRun` | new-op | `hostQueue:editQueuedRun` | controls | — | D1 改队列正文要替换宿主里待派发的载荷，只有宿主能做 |
| `agent:focusedRunSnapshot` | main | `—` | — | — | 按窗口焦点读取 main 持有的 daemon 订阅投影 |
| `agent:focusRun` | main | `—` | — | — | 窗口级焦点书签 |
| `agent:forkSession` | new-op | `sessionLifecycle:forkSession` | navigation | — | App 语义：没有 cwd 时用窗口当前工作区，空 cwd 会话照旧；设备的 sessionFork 要求非空 cwd，不复用 |
| `agent:gitCommitDiffSnapshot` | new-op | `workspaceDiff:gitCommitDiffSnapshot` | source-control | — | 项目授权归 daemon；git 读取跟随授权 |
| `agent:gitDiff` | new-op | `workspaceDiff:gitDiff` | source-control | — | 项目授权归 daemon；git 读取跟随授权 |
| `agent:gitDiffCommits` | new-op | `workspaceDiff:gitDiffCommits` | source-control | — | 项目授权归 daemon；git 读取跟随授权 |
| `agent:gitDiffSnapshot` | new-op | `workspaceDiff:gitDiffSnapshot` | source-control | — | 项目授权归 daemon；git 读取跟随授权 |
| `agent:handoffCursor` | new-op | `handoffCursor:handoffCursor` | navigation | — | F 增量交接：已同步到的轮次在宿主，App 只在换 Provider 时读它 |
| `agent:hostQueue` | new-op | `hostQueue:hostQueue` | navigation | — | D1 队列在宿主：App 读宿主持有的队列，而不是自己重建 |
| `agent:importBillingFixture` | new-op | `billing:importBillingFixture` | analytics | — | 计费账本在 daemon 持有的 scry.db 里 |
| `agent:inspectBackgroundTask` | new-op | `runControl:inspectBackgroundTask` | controls | — | run 登记表在 daemon |
| `agent:invalidateProviderContext` | new-op | `providerContext:invalidateProviderContext` | providers | — | Provider 运行时在 daemon |
| `agent:listArchivedSessions` | new-op | `sessionStore:listArchivedSessions` | navigation | — | 会话账本在 daemon |
| `agent:listCommands` | new-op | `providerCommands:listCommands` | providers | — | 设备 op commands 丢掉 CapabilityEnvelope（unavailable 会变成空列表）；本机要完整 envelope |
| `agent:listProjects` | new-op | `projectStore:listProjects` | navigation | — | 项目目录需单一写者 |
| `agent:listSessions` | new-op | `sessionStore:listSessions` | navigation | — | 本机拿 App 自己的完整会话目录；远程设备的 sessionsPage 投影不变 |
| `agent:listSkills` | new-op | `skills:listSkills` | providers | — | daemon 才能读 Provider 的 skill 目录 |
| `agent:llmPerformanceHistory` | new-op | `llmPerformance:llmPerformanceHistory` | analytics | — | usage JSONL 与 run 状态由 daemon 写 |
| `agent:llmPerformanceSummary` | new-op | `llmPerformance:llmPerformanceSummary` | analytics | — | usage JSONL 与 run 状态由 daemon 写 |
| `agent:loadSession` | split | `sessionHistory:loadSession` | history | main: 应用 daemon 回报的窗口会话选择（setCurrentCwd、会话镜像、角标）后把页交给 renderer | 读页与窗口选择分开 |
| `agent:loadSessionOlder` | new-op | `sessionHistory:loadSessionOlder` | history | — | 翻页读 daemon 自己的历史缓存（由 loadSession 建立） |
| `agent:mcpGuardScan` | new-op | `mcp:mcpGuardScan` | providers | — | MCP 与 trust gate 都在 daemon；Provider 认证队列也在 daemon，App 不能在自己进程里另行认证 |
| `agent:mcpSnapshot` | new-op | `mcp:mcpSnapshot` | providers | — | MCP 与 trust gate 都在 daemon；Provider 认证队列也在 daemon，App 不能在自己进程里另行认证 |
| `agent:newSession` | new-op | `providerContext:newSession` | providers | — | Provider 运行时在 daemon |
| `agent:providerDescriptors` | new-op | `providerCatalog:providerDescriptors` | providers | — | 本机要完整 descriptors（含 controls 与默认模型） |
| `agent:quotas` | new-op | `usage:quotas` | analytics | — | 本机后台服务按各 Agent 的登录身份读取额度，不接受渲染端提供的路径或凭据；可选 providerId 只按白名单筛选要读的 Agent |
| `agent:reauthenticateMcp` | new-op | `mcp:reauthenticateMcp` | providers | — | MCP 与 trust gate 都在 daemon；Provider 认证队列也在 daemon，App 不能在自己进程里另行认证 |
| `agent:recentFolders` | split | `projectStore:recentFolders` | navigation | main: 窗口只渲染；列表来自 daemon 的授权输入，main 不打开该 store | 授权输入单一写者 |
| `agent:recorderContentPage` | new-op | `recorderContent:recorderContentPage` | evidence | — | recorder 记录写在工作区里，由 daemon 读 |
| `agent:releaseQueuedRun` | new-op | `checkpoints:releaseQueuedRun` | controls | — | D1 挂起的队列只能由宿主放行；是否可放行由权威判定 |
| `agent:removePiProfile` | new-op | `piProfile:removePiProfile` | providers | — | Provider 配置随 adapter 一起迁移 |
| `agent:removeProject` | new-op | `projectStore:removeProject` | navigation | — | 设备也读项目目录，必须单一写者 |
| `agent:removeQueuedRun` | new-op | `hostQueue:removeQueuedRun` | controls | — | D1 删除队列条目是宿主的写：设备 stop 只认台账里的 run，排队条目会被当成没在跑 |
| `agent:removeRecentFolder` | split | `projectStore:removeRecentFolder` | navigation | main: 窗口只发请求；删除由 daemon 执行并回新的最近目录列表 | 授权输入单一写者 |
| `agent:renameProject` | new-op | `projectStore:renameProject` | navigation | — | 设备也读项目目录，必须单一写者 |
| `agent:renameSession` | new-op | `sessionLifecycle:renameSession` | navigation | — | App 语义：空 cwd 会话、确认后可删未存档会话、确认框在 App；设备的 sessionAction/sessionDelete 规则不同，不复用 |
| `agent:reorderQueuedRun` | new-op | `hostQueue:reorderQueuedRun` | controls | — | D1 队列在宿主：调序是一次带 receipt 的宿主写入，App 不能只改本地列表 |
| `agent:restartNote` | new-op | `restartNote:restartNote` | navigation | — | C4 重启提示存在宿主：App 只问有没有待续做的后台任务 |
| `agent:revealProject` | main | `—` | — | — | 原生 showItemInFolder |
| `agent:rewindRun` | new-op | `checkpoints:rewindRun` | controls | — | G6 倒回对话会作废这一轮及之后的运行，只能由持有投影与交接游标的宿主执行 |
| `agent:rollbackRun` | new-op | `checkpoints:rollbackRun` | controls | — | D5 倒回会改工作树，只能由持有 git 与检查点的宿主执行 |
| `agent:runCheckpoint` | new-op | `checkpoints:runCheckpoint` | controls | — | D5 有没有可倒回的检查点由宿主回答；App 不能再靠猜，宿主拒绝时才给原因 |
| `agent:runControls` | new-op | `providerCatalog:runControls` | providers | — | 本机按用户权限模式取 run controls；远程设备受 SCRY_REMOTE_PERMISSION_MODE 约束的路径不变 |
| `agent:setCwd` | split | `workspaceSelection:setCwd` | navigation | main: 窗口选择留在 main，按发出顺序生效；daemon 按自己的已知项目校验目录、回 canonical 路径，不落盘 | 窗口选择与已知项目授权分开 |
| `agent:setProjectPinned` | new-op | `projectStore:setProjectPinned` | navigation | — | 设备也读项目目录，必须单一写者 |
| `agent:setSessionArchived` | new-op | `sessionLifecycle:setSessionArchived` | navigation | — | App 语义：空 cwd 会话、确认后可删未存档会话、确认框在 App；设备的 sessionAction/sessionDelete 规则不同，不复用 |
| `agent:setSessionPinned` | new-op | `sessionLifecycle:setSessionPinned` | navigation | — | App 语义：空 cwd 会话、确认后可删未存档会话、确认框在 App；设备的 sessionAction/sessionDelete 规则不同，不复用 |
| `agent:start` | forward | `submit` | — | 不同：远程用 SCRY_REMOTE_PERMISSION_MODE、走 resolveRemoteProjectDirectory、detail 字段更少；本机用用户权限模式（含 full_access）并允许空 cwd 会话。按 grant scope 选策略，两者都不缩水 | 既有 submit（带 intentId） |
| `agent:stats` | new-op | `usage:stats` | analytics | — | usage 来自 daemon 持有的 SQLite 与 usage JSONL |
| `agent:steer` | new-op | `runControl:steer` | controls | — | run 登记表在 daemon |
| `agent:steerQueuedRun` | new-op | `hostQueue:steerQueuedRun` | controls | — | D1：插话要在宿主同一事务里移出队列并记录插话，条目之后不得再被派发 |
| `agent:stop` | forward | `stop` | — | 等价 | 既有 stop |
| `agent:stopBackgroundTask` | new-op | `runControl:stopBackgroundTask` | controls | — | run 登记表在 daemon |
| `agent:syncBillingAdmin` | new-op | `billing:syncBillingAdmin` | analytics | — | 计费账本在 daemon 持有的 scry.db 里 |
| `agent:testMcp` | new-op | `mcp:testMcp` | providers | — | MCP 与 trust gate 都在 daemon；Provider 认证队列也在 daemon，App 不能在自己进程里另行认证 |
| `agent:traceAck` | main | `—` | — | — | renderer 消费回执 |
| `agent:traceResynchronized` | main | `—` | — | — | main 的投递桥状态 |
| `agent:turnTerminalEvidence` | new-op | `turnEvidence:turnTerminalEvidence` | evidence | — | 归档终态由 daemon 写 |
| `agent:unreadSessions` | main | `—` | — | — | badge 由 main 渲染 |
| `agent:usageAnalytics` | new-op | `usage:usageAnalytics` | analytics | — | usage 来自 daemon 持有的 SQLite 与 usage JSONL |
| `agent:usageCredits` | new-op | `usage:usageCredits` | analytics | — | usage 来自 daemon 持有的 SQLite 与 usage JSONL |
| `agent:usageStats` | new-op | `usage:usageStats` | analytics | — | usage 来自 daemon 持有的 SQLite 与 usage JSONL |
| `agent:viewSessions` | main | `—` | — | — | badge 由 main 渲染 |
| `agent:watchSessionDetail` | main | `—` | — | — | 窗口维护当前会话的订阅焦点，daemon 仍校验并读取详情 |
| `app:copyText` | main | `—` | — | — | 剪贴板 |
| `app:openFilesAndFoldersSettings` | main | `—` | — | — | 打开系统设置的隐私权限面板 |
| `app:performanceDiagnosticsEnabled` | main | `—` | — | — | 本机性能开关 |
| `app:qoderAuthAccess` | main | `—` | — | — | 探测本机 App 对 Qoder 登录数据的访问权限 |
| `app:rendererRestart` | main | `—` | — | — | 窗口行为 |
| `app:reportRendererPerformance` | main | `—` | — | — | renderer 自报指标 |
| `app:setTheme` | main | `—` | — | — | 窗口主题 |
| `artifact:add` | main | `—` | — | — | 在窗口选择的会话项目中保存文件快照 |
| `artifact:capture` | main | `—` | — | — | 在独立 Electron 视图中截取画板 |
| `artifact:hide` | main | `—` | — | — | 关闭窗口内的网页预览 |
| `artifact:list` | main | `—` | — | — | 读取本机托管会话的作品目录 |
| `artifact:move` | main | `—` | — | — | 同步窗口内的预览位置 |
| `artifact:read` | main | `—` | — | — | 读取会话作品快照 |
| `artifact:show` | main | `—` | — | — | 在窗口内创建隔离网页预览 |
| `dingtalk:conversations` | main | `—` | — | — | 通过 dws 只读列出钉钉会话 |
| `dingtalk:downloadAttachment` | main | `—` | — | — | 按需下载钉钉文件到受限媒体缓存 |
| `dingtalk:image` | main | `—` | — | — | 按需下载钉钉图片到受限媒体缓存后预览 |
| `dingtalk:mentions` | main | `—` | — | — | 通过 dws 只读读取 @我 的钉钉消息 |
| `dingtalk:messages` | main | `—` | — | — | 通过 dws 只读读取钉钉消息 |
| `dingtalk:quote` | main | `—` | — | — | 准备引用文本并下载受限附件 |
| `dingtalk:recentConversations` | main | `—` | — | — | 通过 dws 只读读取最近活跃钉钉会话及摘要 |
| `dingtalk:searchConversations` | main | `—` | — | — | 通过 dws 只读搜索全部钉钉会话名称 |
| `dingtalk:searchMessages` | main | `—` | — | — | 通过 dws 只读搜索钉钉消息 |
| `dingtalk:setAgentRead` | main | `—` | — | — | 保存是否允许 Agent 会话读取钉钉的显式开关 |
| `dingtalk:status` | main | `—` | — | — | 读取 dws 登录与 profile 状态 |
| `dingtalk:unreadConversations` | main | `—` | — | — | 通过 dws 只读读取未读钉钉会话 |
| `editor:create` | main | `—` | — | — | 为当前会话创建本机可编辑作品 |
| `editor:list` | main | `—` | — | — | 读取当前会话的本机可编辑作品列表 |
| `editor:show` | main | `—` | — | — | 在独立视图中打开当前会话的本机编辑器 |
| `fleet:request` | new-op | `fleetDesktop:request` | compose | — | daemon 本地端点校验 FleetRequest，再交给注入的已授权 FleetPort；未知结果不自动重试 |
| `hostMetrics:read` | new-op | `localHostMetrics:read` | resources-shell | — | 机器页「本机」资源（P8 §5）：只有 daemon 能跑 ps，main 不允许引入 child_process；返回值含 PID，只在本机 grant 下发 |
| `remote:backgroundService:quit` | main | `—` | — | — | 原生二次确认框、向 daemon.lock 登记且身份复核一致的进程发 SIGTERM、app.quit；撤销或停止中 App 无法调用 daemon op |
| `remote:backgroundService:reconnect` | main | `—` | — | — | §13.2 链路：本机 grant 已被撤销，App 不能再调用 daemon 的任何 op；确认框、按身份停止、删除被拒的本机凭据、重新入网都在 App |
| `remote:backgroundService:restart` | main | `—` | — | — | 版本不一致时 App 不与 daemon 通话；确认框、按身份停止与启动对应版本的后台服务都在 App |
| `remote:backgroundService:runtimeNotice` | main | `—` | — | — | 读取 main 内存里当前的回退拉起或策略差异提示，不主动拉起 daemon（P5-2 S4） |
| `remote:backgroundService:setLoginStart` | main | `—` | — | — | 开启前在 main 弹原生确认框，并由 main 按自身路径写入并操作 LaunchAgent / systemd 用户服务；renderer 只传布尔值（P5-2） |
| `remote:backgroundService:setUsageLimitResume` | main | `—` | — | — | 写入上述开关：只接受一个布尔值，路径由 main 决定；写入后 daemon 下一次判断即生效（C4） |
| `remote:backgroundService:status` | split | `localBackgroundService:status` | remote | main: 连接结果（就绪、版本不一致、未授权、不可用及原因）、userData 位置与 daemon.lock 登记且身份复核一致的 pid 由 App 自己确定；连接就绪时才向 daemon 询问其余字段，问不到的显示为未知 | 设置页「后台服务」状态 |
| `remote:backgroundService:usageLimitResume` | main | `—` | — | — | 读取 App 自己写的「用量限额到期后自动继续」开关；daemon 调度器读同一个文件，所以这里不向 daemon 询问（C4） |
| `remote:desktop:disable` | new-op | `localDesktopHost:disable` | remote | — | 本机宿主的桌面接入：daemon 模式下宿主在 daemon |
| `remote:desktop:invite` | new-op | `localDesktopHost:invite` | remote | — | 本机宿主的桌面接入：daemon 模式下宿主在 daemon |
| `remote:desktop:status` | new-op | `localDesktopHost:status` | remote | — | 本机宿主的桌面接入：daemon 模式下宿主在 daemon |
| `remote:device:revoke` | new-op | `localPairing:revoke` | remote | — | 配对权威随 daemon 迁移 |
| `remote:hostAdmin:setCliApproval` | split | `localHostAdmin:setCliApproval` | remote | main: 检查实验开关、连接就绪与单布尔参数；开启前在 main 弹原生确认框说明后果，确认后再经本机 op 写入 daemon；关闭不确认 | 设置页「允许命令行批准」开关（P5-5b，受 SCRY_EXPERIMENTAL_HOST_CLI=1 隔离） |
| `remote:pairing:begin` | new-op | `localPairing:begin` | remote | — | 配对权威随 daemon 迁移 |
| `remote:pairing:cancel` | new-op | `localPairing:cancel` | remote | — | 配对权威随 daemon 迁移 |
| `remote:pairing:confirm` | new-op | `localPairing:confirm` | remote | — | 配对权威随 daemon 迁移 |
| `remote:status` | new-op | `localHostStatus:status` | remote | — | 宿主状态由 daemon 持有 |
| `runTraces:ack` | main | `—` | — | — | main 投递桥记账 |
| `runTraces:confirm` | main | `—` | — | — | main 订阅状态 |
| `runTraces:resync` | main | `—` | — | — | main 订阅状态 |
| `runTraces:setLegacyDemand` | main | `—` | — | — | 窗口焦点决定 |
| `runTraces:subscribe` | main | `—` | — | — | main 拉流后分发 |
| `runTraces:unsubscribe` | main | `—` | — | — | main 拉流后分发 |
