# 后台任务与后台通知

## Sub-features

- 后台任务面板：轮次里显示运行中的后台任务、命令、任务 ID、观察时间、状态，可展开详情、查看输出、停止；轮次完成后只保留仍运行的任务，已结束的命令不再回显。状态区分运行中、等待结果、已失联和已完成/失败/停止；运行中的子任务显示“运行中”，不显示成父会话的“等待结果”；失联不是终态，也不显示为已完成。
- 原生任务身份与归并：任务按受管绑定、原生 `runId`、`attemptId` 和必要的 `childId` 区分，工作流/步骤可共享 `runId`，不能只按 `runId` 合并；重试保留旧尝试，迟到旧事件不能改写新尝试。临时启动行只在回执或桥接 `toolCallId` 可信且唯一时升级为真实任务；多结果启动作为发起关系关联多项任务，不把多项合并。桥接事件与原生通知把 `runId` 当占位 `attemptId` 时按无尝试证据归并；顶层 `childId` 行有 root 兄弟时不作为 owner，缺少 root 时保留自身为可投递 owner；带 `parentId` 的活跃嵌套子任务持续被跟踪、固定并阻塞父 root 早醒，但共享父 root 的交付单元；仅随启动回执共享 `toolCallId` 的展示步骤不阻塞 root；桥接缺失 kind 不当作明确 kind 证据，只有明确 kind 才作为显式证据；终结的非 host run 按 run 独立释放，不因其他活跃或失联兄弟持续固定轮询，pending 与未协商的 hostDelivery 仍延迟等待；同 `runId` 下命名的子步骤证据可晋升已有占位行，不合并并行同名不同尝试，也不改写父行。新快照按实例、作用域、revision、complete 判新旧，补查按目标去重；完整补查只判所属 `runId`（或命中的命名 `childId` 目标）及其已知后代，未列出的同 run 尝试和嵌套 children 失确认并清检查/停止能力，但同快照已报告的工具冲突行、无法归属父链或共享父链存在范围外候选的行不按缺席降级，且不撤销请求后到达的新证据或已受理停止；截断不证明缺席，缺席不证明结束；只有明确终态才结束对应尝试。
- 原生任务时钟与失联：观察时间 `lastEventAt` 取自任务证据，不随轮询或投影调用推进，重复空轮询不改变状态或 revision；widget 清空、新的 widget 快照和进程失联按各自边界事件时间记录，仅 UI status 帧或轮询不推进；静默或失败不由流逝时间推断。失联在边界时间更新证据与 revision，之后冻结最后可信证据并清掉检查/停止能力；失联不是终态，恢复控制前需重验绑定与能力。
- Provider 归属与标题：任务面板显示 Provider 名（含 Rotom）与任务 ID；`[prompt redacted]` 等占位使用稳定任务兜底标题，不进入按钮 aria-label 或详情标题。iOS 后台摘要按来源 Provider 显示品牌名（如 Pi/Rotom），未知 id 保留原值；会话行 Provider 图标/主题色和 Provider 名称均包含 Rotom，不写死为 Pi。
- 模型尝试与用量覆盖：任务详情按顺序显示已证实的模型尝试（模型未标明时明确写“模型未标明”，不冒充用户指定或默认模型）、每次成败与退出码、各自的用量数字和覆盖状态（完整/部分/不可用）；不展示原始诊断文本，不把多次尝试用量累加，缺字段时隐藏而不显示为 0；模型尝试错误只保留结构化分类（`reported` / `nonzero_exit`），不保留原始错误文本。
- 后台通知：不在当前查看的会话新变为待查看/完成/失败/需要回答时，侧栏底部出现短通知；可打开或关闭。通知带来源归属（Provider 或「会话」）；IPC 错误只显示首行并隐藏绝对路径，不把裸文件路径当名称。
- 原生子 Agent 通知边界（Pi/Rotom）：`subagent-notify` 始终作为私有证据，不进入 Scry 的公开消息、任务投影或宿主唤醒；仅当结构化字段精确匹配到唯一任务尝试时才更新该任务，混合 `items` 中未匹配项不建假任务也不改其他任务。未关联通知（无引用、未匹配、歧义、进程失联后）只在本机受管诊断 `pi-run-diagnostics.json` 保留有界分类记录（类别、时间、数量），不记录正文、原始任务/会话 ID、提示词或原始错误文本。
- 后台服务提示条：后台服务异常/版本不匹配时提示并跳到设置「后台服务」。
- 重启说明：中断或重启后显示可核对说明，不把旧轮次显示成完成。
- 同一次运行收到两次同步回复时，只有较新的请求可以重置列表和确认接收。用 `node scripts/background-work-ui-smoke.mjs` 检查反序返回和断线恢复。
- 手机读取 Pi 或 Rotom 最近历史时，完整列表为空才清掉旧摘要。按轮次过滤后为空或没有新事件时，上一轮仍在执行的任务应继续可见。用 `src/main/remote/history-reader.test.ts` 核对续聊、归档重开、清空与再次新增。
- `src/main/providers/pi-bridge-handshake.regression.test.ts` 检查首次绑定、重新绑定和完整空回执。等当前会话和实例确认后才能清空，缺少任务列表、只读单个任务和截断的回执均不能确认。重复空轮询保留第一次确认时间。
- 通知不是证据：它只是侧栏动态的转述，不替代 trace、归档和运行状态。

## How to get to it (user POV)

运行一个带后台命令的任务，在轮次卡片里展开任务看输出或点停止。让另一个会话在后台结束/等待时，看侧栏底部后台通知；点通知跳到该会话，点 `×` 关闭。服务异常时点顶部提示条进设置。

## 怎么验证

- 用 `orchestration-authority-delegation.test.ts` 保持 Pi 和 Rotom 原归档不变，让完成或失联状态晚到。核对后台任务所属的 Provider、配置、目录、会话、发起运行与尝试。完成时只排一次回报，失联时明确标为未知。
- `pi-task-status-store.test.ts` 覆盖同一原生会话号在不同 Profile 间复用。带 Profile 的读取只返回该 Profile 的任务，后一次写入不改变其他运行的归属。
- 用 `conversation-turn-history.test.ts` 在同一页读取旧 Pi 和新 Rotom 两轮。即使复用原生会话号，迟到的结果也只更新相应绑定的任务。
- Qoder 把后台任务交给会话继续监听时，前台快照也会出现 `unconfirmed`。用 `session-delegation-model-background.test.ts` 区分正常交接和明确的 `runtime:background_unresolved`，核对迟到的完成通知只唤醒一次。

- 核对紧凑卡片的浅色和深色模式。分别在默认与系统减少动态效果时检查，等卡片继承的颜色过渡结束，再读背景、前景、键盘焦点与窄窗溢出。

- 单测：`npx vitest run src/renderer/components/BackgroundWorkPanel.rotom.test.tsx src/renderer/components/background-work.test.tsx src/renderer/background-notices.test.ts src/renderer/components/BackgroundNotices.test.tsx src/renderer/constants/ipc-error-copy.test.ts src/renderer/hooks/useBackgroundServiceNotice.test.ts src/main/background-task-control.test.ts src/daemon/agent-wake-background.test.ts src/main/providers/pi-background-wake.integration.test.ts src/main/providers/pi-run-diagnostics.integration.test.ts src/main/providers/pi-task-private-notify.test.ts src/main/providers/pi-task-state.test.ts src/main/providers/pi-session-observer.test.ts src/main/providers/pi-session-tracking.test.ts src/main/providers/pi-task-clock.test.ts`；跨仓协议设置 `ROTOM_PROTOCOL_FIXTURES` 后跑 `src/main/providers/pi-rotom-dual.integration.test.ts`，须确认实际执行而非 skip。
- 渲染夹具：`npm run test:background-ui`（`scripts/background-work-ui-smoke.mjs`）。生产组件在沙箱 fixture 里跑，包含 Rotom Provider 归属与运行中子任务文案；没有真实 daemon/Provider。
- iOS 离线检查：`python3 apps/ios/Checks/background-summary.py` 编译生产 `ConversationCopy.background(source:)` 并核对 Pi/Rotom/未知 id 归属；`python3 apps/ios/Checks/theme-motion.py` 核对 Rotom 主题色与 `r.circle` 图标；`python3 apps/ios/Checks/tool-groups.py` 注入 `ConnectionCopy` Provider 名称。三项需要 macOS/Swift 工具链，未跑时标未验证，不能当移动端真机验收。
- 真实 App：用真实/受控 Provider 起后台任务，核对 Provider 记录和 run 终态；后台通知用两个会话切换触发。
- 核对副作用：停止请求到达任务且状态/退出信息更新；重开仍显示正确状态；已完成的轮次不显示失败/完成的后台命令，仍有运行中任务时才显示面板；通知只针对未查看会话的新变化。
- 核对原生任务身份与时钟：同一 `runId` 的不同 attempt/步骤不合并；完整 task 作用域回复清掉未列出同 run 旧尝试和嵌套后代的能力但不伤其他 run 或更新证据；迟到、截断或旧实例/旧范围快照不改写旧尝试；共享 `runId` 的命名子步骤晋升占位行且不碰父行；空闲轮询不推进 `lastEventAt` 或 revision；失联保留证据并清除停止能力，且保持非终态；运行中子任务不显示为“等待结果”。
- 点通知应切到目标会话并清除该通知，关闭后重开不再显示同一条。通知到期时，核对[侧栏点击仍命中原会话](session-rows-and-activity.md)。
- `src/daemon/host-process-native-wake.test.ts` 使用隔离 daemon、Pi 适配器与受控 RPC 进程。原生后台结果必须核对外部会话和目录，用原始运行账本 ID 找到父会话。已由原生端接管时不得再次唤醒。核对下一次输入的真实内容和次数。
- 兼容旧 Rotom 的同一任务多次尝试。`pi-session-observer.test.ts` 复现内存与磁盘先后报告不同尝试的情况。只在完整会话快照含同任务的明确终态、此前确认的尝试缺席时按 ID 补查。只采纳本次会话和实例中原尝试的唯一终态。保留两条身份，不添加控制按钮或二次唤醒。
- 停止请求须对应当前会话中可停止的顶层任务。双方协商 `stopAttempt.version=1` 后还需核对真实 `attemptId`。桥接换代、身份冲突、拒绝、回执不明时禁止改用旧请求重试。旧版只支持按任务编号停止，多次尝试有歧义时拒绝。用新旧两版 `ROTOM_PROTOCOL_FIXTURES` 分别运行双仓测试，再验点击停止、实际退出与结果归属。

## Gotchas

- 隐藏 fixture 通过只说明卡片渲染和交互，不证明任务真的在跑、停止真的生效或 Provider 已退出。
- 后台通知不是系统通知，也不是成功证明；已完成/失败的判定仍看 trace 和持久记录。
- 不要只看通知出现就以为会话状态更新；切回会话后要检查未读、等待和终态。
- 停止后台任务在远端/旧版本可能不可用，要显示不可用而不是假按钮成功。
- 重启说明和旧轮次不能覆盖成新结果；核对原始任务 ID 和重启后的记录。
- 用 `src/daemon/local-ops/restart-note*.test.ts` 核对「继续」只接受最后一次本地运行的匹配说明，重验原生会话、模型、权限和工作区。说明消费、受理和信任快照一起提交，拒绝或回滚时不消耗说明。旧文案与进程丢失提示缺少来源证明，只能在下一次普通发送时带入一次，不能推断授权。在 `host-queue-restart-ui-checks.mjs` 验证，只有宿主明确回报可继续时才展示按钮。旧主机没有这个字段时保留普通发送提示。
- `src/daemon/host-process-restart-source.test.ts` 通过 Qoder 适配器和离线 SDK 验证断流、重启、显式继续。仅核对上次启动后的本地 Qoder 失败记录，检查最近 32 个候选、归档累计最多 32 MiB。查不到匹配的未决证据时不推断任务已取消。Pi 和 Rotom 没有此上报。
- `src/daemon/host-process-restart-note.test.ts` 核对 Provider 首次尝试普通输入时才消费匹配提示。启动失败、自动唤醒、控制指令与别的会话不得取走提示。原始任务标识留在归档里，用户正文与实际发送输入各自核验。
- 通知只覆盖未查看会话的新变化；已查看或已关闭的通知不能重新出现。
- 失联/断连任务保留最后可信证据，不能因为暂时不可达就标为完成或清掉任务。
- 运行中的子任务显示“运行中”，不能显示成父会话的“等待结果”。
- 原生任务不能只按 `runId` 去重：重试和共享 `runId` 的步骤必须分开，`attemptId === runId` 只是占位；没有可信且唯一的回执/toolCallId 不升级临时行；迟到事件不能重开终态尝试；截断、省略、旧实例/旧范围快照和补查失败都不能证明任务结束或不存在，只有明确终态才结束尝试。
- 工具回执、快照和通知按同一身份规则匹配。首尾空白统一处理，带控制字符的 ID 不参与关联。多任务回执不借用彼此的时间戳，公开角色名优先于说明。重连后核对嵌套任务仍只唤醒它所属的运行。 若协议的停止或检查请求不能区分同一任务的多次尝试，不显示也不发送有歧义的操作。
- `lastEventAt` 是证据时间：不要用当前时间、轮询时间或投影调用刷新；也不要因过了很久就把任务判为安静或失败。
- iOS 后台摘要必须按 Provider 来源归属，不能写死“Pi 后台任务”；未知 Provider 保留原 id。iOS 离线检查或渲染 fixture 通过不等于真机或完整 App 验收。
- 模型尝试只是已证实的运行时记录：不使用用户请求模型、默认占位或旧字段推测；原始 `error` 诊断不得直接进入界面，多次尝试的用量不能求和。
- 私有 `subagent-notify` 与模型错误只保留分类/数量：`subagent-notify` 不直接进入公开消息或宿主唤醒，只有精确匹配到的唯一任务尝试状态变化才走既有任务/唤醒判断；未关联通知不建任务、不改状态、不唤醒，记录仅含类别、时间、数量，不能据此恢复任务名、原始 ID、提示词或原始错误文本，也不要把分类推断成原始诊断。模型尝试只保留 `success`、已观测用量与有限错误分类，`success` 单独即证据；未观测用量不补 0；尝试超过上限或桥接帧预算裁剪时跨桥接与宿主保留截断标记并投影为 `partial`，恰好 32 条保持完整；仅收到截断哨兵时保留已有尝试证据而不伪造空列表，无旧证据时不补造尝试；空列表或未提供不改变同一尝试已证实用量，也不传给新尝试；桥接深度截断的作用域补查不伪造 `complete`；桥接帧不超过宿主 16 KiB 上限，多字节内容不得截坏。
