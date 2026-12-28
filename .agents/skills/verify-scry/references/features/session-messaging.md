# 会话间消息

## Sub-features

- 项目主对话可按目标使用现有会话工具。只有人工发起、会话间消息已开启且当前 Provider 实际获得分派工具时才追加协调说明。普通会话、子任务和自动唤醒不继承说明。跨轮列表最多显示 32 项，查看不领取结果，不赋予新的审批或停止权。
- 协调者从最多 32 条任务中查看 6 条摘要。待处理事项优先，其次匹配公开标题，匹配分数不授权。续派使用当轮 `continueThread`，只接受同一项目下空闲、已完成、原授权和原生绑定仍有效的直属工作线程。每次获得新的 `taskId`，原执行对话和上下文保持不变。
- 标题先脱敏。对话里发过许多任务后，仍能看到较早任务的下级问题和消息审批。已撤权或接管的会话不能把用户仍需处理的问题挤出协调说明。

- 普通发送：`scry_session_send` 给已有会话追加消息，支持自动、立即、排队、插话、重启模式；目标保留自己的目录和上下文。它不是受管委派任务，不建任务卡、不产生受管唤醒，也不能用任务选择器读取或随协作任务一起停止。
- 受管委派：`scry_session_delegate` 默认新建一个独立受管子会话；子会话首轮只收到 `task` 正文，不带父历史、摘要或父续接标识。默认继承发起会话 cwd；返回 `taskId`/`parentRunId`/`sessionKey`/首次 `runId`/阶段和已解析目标。同 `clientRequestId` 同参幂等复用，异参冲突；受理不等于建档、开跑或完成。
- 授权与撤销：同工作区普通发送首次也由宿主自动签发 grant（`actor=system`、`source=auto`），不弹窗，也不显示成用户批准；只有旧版遗留的待审批请求仍交用户决定，新发送不进入旧审批流，会话消息关闭或显式撤销后拒绝。受管委派同样由宿主自动记录来源；目标权限不得超过发起方，不支持的权限档位直接拒绝，不擅自提权（含跨 Provider 全权限，须双方都支持）。显式撤销阻断新委派、尚未建档的委派完成和受管唤醒，即使经过开关重置、事件保留清理或重启；仅能证明为自动撤销的 grant 不阻断；V30 前缺证据的历史撤销记为 `unknown`，按显式撤销失败关闭。
- 消息卡与协作状态：目标会话显示「跨会话消息」卡（目标、模式、投递状态、跳数、队列位置），来源会话显示「来自…的 agent」徽标。协作树显示当前/其他协作根与运行状态；`SessionCollaboration.roots` 包含所有活动根和按实际结束时间倒序的所有已结束根（不再截断），`threads` 按线程合并轮次并以最新轮为主摘要；面板支持全部/进行中/已结束筛选与空态，可切换查看 历史轮次和已结束任务；等待中/已失联独立显示，不推断为完成；停止前二次确认，仅按授权线程当前轮次 `runId` 停止受管任务，禁止停止主会话、历史轮次或其他执行；成员带 `taskId`（首个 ledger runId）、`parentRunId`/`grantId` 时显示公开短后缀，标题和任务文本去除脱敏占位与裸宿主路径。
- 结果交付与唤醒：默认异步，每个终态结果立即尝试唤醒父会话；父会话忙则排队，同父运行已有排队唤醒时合并引用，唤醒启动后冻结该代，迟到结果进入下一代。`mode=wait` 直接返回结果且不再额外唤醒；独立 `wait` 返回 `read_result` 时释放 waiter，未 read 的结果转异步唤醒，已 read 仍确认并取消排队唤醒；等待超时、调用中断或进程重启后，未消费结果转异步唤醒（启动同步会重新排队）。停止、撤销或用户接管后取消未发唤醒；临时归档只挂起未发唤醒并在恢复后重建，显式撤销才永久阻断；子任务提问/审批立即作为阻塞项返回并撤掉旧通知；多个阻塞并存时只返回并消费尚未通知的下一个阻塞项，外层 `blocker` 与 `task.blocker` 一致；运行停止或后台未决时结果保持 unknown，不推断完成。任务自身运行已结束但仍 blocked/waiting（子任务未结束或后台未决）时结果只算进度：不写成完成唤醒、不标已送达，等阻塞解除/后台结束进入终态后才交付和确认；并发等待同一阻塞时只有一个 waiter 能消费该通知。保留清理裁剪准入事件后，已证实开始的唤醒仍保留 started/delivered，未派发即停止（含 steer 未确认的队列停止）不得当作已启动或已送达。
- 错误与边界：被拒绝显示原因/错误码；目标不存在、无权限、提权、跨工作区、trust/指纹失败、未知投递不能伪装成已送达。普通会话中断（`sessionKey`）的 `reason` 照常生效；受管任务取消（`taskId`）为兼容仍接受 `reason` 但只做 schema 校验，不转发、不回显、不记录或散列原文，落盘只用固定控制标记 `delegation_cancelled:<taskId>`。

## How to get to it (user POV)

在项目主对话发出具体改动，再补充同一功能的修改。主对话应优先续用相关的已完成线程。直接提问、只讨论方案或汇总进度可原地回答。指定新线程时另开。

给已有会话追加普通消息，由 Agent 调 `scry_session_send`；要求独立执行会话，由受管 Agent 调 `scry_session_delegate`，再由父会话的 `wait`/`read` 取结果或接收异步唤醒。目标会话的对话流出现消息卡，来源会话里点来源徽标可跳转。

## 怎么验证

- 在 `host-process-delegation.test.ts` 核对第二次修改恢复首轮原生会话，桌面与配对端看到一条线程、两轮输出。用 `session-delegation-flow.test.ts` 检查并发重试只提交一次、旧任务号不能领取和独立唤醒。用 `project-chat-followup-view.test.ts` 排除普通消息和无关会话。
- 运行 `npx vitest run src/daemon/host-process-delegation.test.ts src/daemon/project-chat-tasks.test.ts src/main/conversation-project-input.test.ts`。由桌面和配对端读取同一项目，分派三个受控任务。一个任务等待提问时，其余两项应完成。读取任务列表和历史后，原运行仍可领取结果。单独停止等候项，另两项保留完成状态。

- 用真实回环 MCP 确认首次读取前撤权或用户接管时，`result` 和 `task.result` 都只保留状态和投递证据，不给正文或翻页信息。已确认的同一版本仍能重读。
- 录制器保留精确答复时，后台状态来自同一轮归档。有活动工作时继续等待，归档确认结束后再回送正文，后台失联仍标未知。
- 迟到的任务状态落盘后，正在等待的父运行直接核对结果。未发出的通知若从待核对变为已完成，更新同一条通知，保持原引用。已发出的通知不重发。

- 用 `host-process-delegation.test.ts` 从父运行经 MCP 读取任务，核对返回正文与助手实际回复完全相同。用 `session-delegation-model-archive-path.test.ts` 覆盖内联和外置回复、跨页字符、损坏或越界引用，以及按运行归属读取的旧归档。只看到完成回执时不能声称已取得正文。

- 单测：`npx vitest run src/renderer/collaboration-model.test.ts src/renderer/components/SidebarProjects.collaboration.test.tsx src/renderer/session-messaging-header.test.tsx src/daemon/session-messaging.test.ts src/daemon/local-ops/session-messaging.test.ts src/daemon/session-messaging-admin.test.ts src/daemon/mcp/session-approval.test.ts src/renderer/hooks/host-queue-identity.test.ts src/daemon/session-delegation.test.ts src/daemon/session-delegation-settlement.test.ts src/daemon/session-delegation-model-result.test.ts src/daemon/session-delegation-flow.test.ts src/daemon/session-delegation-delivery.test.ts src/daemon/session-delegation-delivery-recovery.test.ts src/daemon/session-delegation-grant-revocation.test.ts src/daemon/session-delegation-stop-boundary.test.ts src/daemon/session-delegation-wake-coverage.test.ts src/daemon/mcp/groups/session-delegation.test.ts src/daemon/host-process-delegation.test.ts src/daemon/orchestration-trust-gate.test.ts src/host-runtime/orchestration/migrations-v30-grant-revocation-source.test.ts`
- 受控 daemon 集成：上述 `session-delegation*.test.ts`、`host-process-delegation.test.ts` 和 `mcp/session-approval.test.ts` 走真实 MCP 入口、EventSink、对话 JSON 落盘和 outbox，不调用真实 Provider；覆盖普通发送自动授权与旧请求处理、建档幂等、首轮只带 task、trust gate、重启恢复、权限不越级、自动/显式撤销与 V30 迁移。
- `host-process-mcp-injection.test.ts` 核对目标原生会话实际收到消息。自动准入或处理遗留审批时，新的运行必须和仓库信任快照一起落盘。写入失败时不得派发或留下半条运行，已有回执不能用新配置补授权。
- 渲染验证：`collaboration-model.test.ts`、`SidebarProjects.collaboration.test.tsx`、`session-messaging-header.test.tsx` 走真实协作模型和组件渲染（不是旧 IPC stub smoke），只证明组件与协作树投影，不证明 daemon 送达。
- 真实一轮：`npm run build && node scripts/session-messaging-real-turn-smoke.mjs`。它会调用真实 Provider，消耗额度，只在获授权时运行；不能替代受管委派路径的验收。
- 核对副作用：普通发送在目标会话新建 run 或进入队列表，并记录宿主 `actor=system` 的 `source=auto` grant；首次受管委派完成后才生成带来源谱系的子对话 JSON、自动 grant、子会话/首个 run 与 `provider.run.start` outbox。显式撤销发生在建档前：委派完成失败，不写子对话 JSON，也不建子会话、首个 run、outbox 或唤醒；已建档（stage ready）后显式撤销父准入授权不回滚已有子对话/会话/run/outbox，但尚未发送的受管首轮派发和未发受管唤醒会被拦下或取消；仅普通消息 grant 的撤销只影响后续新发送，自动撤销（父正常结束或补偿）不阻断已获准的首轮派发。`wait`/`read` 确认结果后取消排队唤醒，重启后按原任务与首次 `runId` 读回未消费结果或重新排队。
- 检查目标忙碌时是 queued 并带回执，投递开始只算 started；没有回执时显示未知，不自动重发。普通发送 run 的 intent 为 `session-message:`，用 `taskId` 读取应报 `target_not_allowed`，也不产生受管唤醒。

## Gotchas

- 普通 send 与受管委派不能混：普通消息 run 不是受管任务，不唤醒父会话，不随协作任务停止，也不能用 `taskId` 读取；协作树和唤醒只认同真正的委派谱系。 本机委派只用 `taskId`，跨机会话用 `sessionKey` 和 `machineId`，混用时读取、等待和中断都必须拒绝。
- 受理、建档、派发、完成分开核对。事务回滚后同参同键可重试，异参冲突。旧委派被删或换代时，旧调用保留受理身份并返回建档失败，不能等待或清掉新任务。清理失败会延后，已开跑子会话必须保留。 新委派在受理前拒绝历史专用配置和以斜杠开头的正文。路径放在说明文字之后可以发送。
- 子会话首轮只收到任务正文：不要把父历史、摘要、父会话 ID/游标/凭据带进去；共享 cwd 或继承模型配置不等于共享上下文。
- 显式撤销不等于删除已建档记录：不要把撤销写成会抹掉已写入的子对话 JSON、子会话、run 或 outbox；验收要分清“建档前撤销阻止创建”、“已建档后显式撤销拦下未发首轮/唤醒（不删除记录）”和“自动撤销不阻断已获准首轮”。
- 自动撤销不阻断后续委派；显式撤销即使经历开关重置、保留清理或重启也仍阻断新委派、未建档完成、已建档未发首轮和受管唤醒；V30 前无法证明来源的历史撤销按 `unknown` 失败关闭，不要放行。 对这类旧授权再显式撤销后，不能自动重授。
- 受管唤醒默认逐项触发，仅在排队时合并同父运行的结果；启动后冻结该代，迟到结果进入下一代且只投一次；停止、撤销、接管后取消未发唤醒，不能跨层双投。 单个提问被 wait 消费后，即使唤醒已发出或重启，下一次等待也不会重复返回同一提问。只查状态不拼接长正文。
- `host-process-delegation.test.ts` 分别验首条和排队合并的唤醒。继续父会话时沿用原 Provider、配置、原生绑定、模型与权限，派发前剔除已经撤权的结果。只剩旧正文、权限或绑定不匹配时核对 `not_sent`，不新建会话。 重复相同委派时只有一个子任务。等结果唤醒排队后，逐个核对父运行下的两个编号是原子任务和对应唤醒，且任务正文只交给 Provider 一次。
- 受管唤醒重启遇缺失授权基线：旧唤醒在派发前失败关闭，queued 和 recorded 都一样；无基线结果保持 pending、不写 noticeReceipt/claimReceipt、不重复重排，未启动的唤醒不能报 delivered。混批只 withhold 无基线 ref，授权后的有效 ref 照常 delivered/confirmed；已实际启动的旧唤醒重开仍为 delivered。单条或整批无基线时父运行已终态且唤醒未启动，没有活动 caller，`scry_session_read` 取回报 `target_not_allowed`；混批替补唤醒启动后可由该活动 caller 显式确认旧结果，确认后不重建、不重投。
- 停止协作只停受管任务树，不能把普通 `session-message` 子 run、主会话和用户手动发起的任务一起停掉；原生子节点只按实际能力停止。同一排队条目被多个受管任务暂停时，要等最后一个受管停止结束才释放队列挂起，其他活动委派暂停未结束的重试保留挂起并返回未完成，不能清掉用户暂停。
- 渲染单测的通过不代表消息送达；必须核对 daemon/持久记录和目标 run，发送回执卡和来源徽标要在重启后仍能读回。
- 旧错误码会映射：`session_message_not_granted` 对外是 `target_not_allowed`，不要按内部名写验收。
- 很多 Provider 的插话/Steer 不留会话事件；没有目标记录时只能证明调用和回执，不能宣称结果已验证。
- 普通发送首次也由宿主自动授权（`source=auto`），不弹窗；不要把自动授权显示成用户批准，也不要把旧版遗留待审请求当成所有新发送的必经步骤。
- 普通消息的授权不会跨开关恢复：关闭任一端会拒绝待确认请求、撤销涉及该端的授权，关闭期间拒绝新发送；重新开启不恢复旧授权，调用方关闭再开启后只能重新申请新授权；单独撤销阻止该方向继续发送，投递检查未通过时的补偿撤销不阻止再次申请（`docs/plans/remote-runtime-v2/P6-session-messaging.md:116`）。不要与受管委派的显式撤销混为一谈：后者跨开关重置、保留清理和重启仍阻断。
- 协作树里的派发关系只来自成员/账本字段；不要从标题相似或时间先后猜父子关系。
- 受管委派集成测试不要以 orchestration 终态或会话 `activeRunId` 为空代替真实收敛：本地 finalize 与 catalog 镜像写仍在异步进行，须等 `localBackgroundService` 的 `activeRuns=0` 并回读 `app-sessions.json` 后再关闭 daemon，否则写入会撞上已关闭的数据库。
- 删除旧委派/子会话后，同 `parentSessionKey`+`clientRequestId` 再受理（重启或轮换 `providerSessionKey`）是新一代实例：旧 accepted 的 complete/fail 系统回执仍留在 `orch_command`，不能当成本代已建档或已失败，删旧建新后必须真的重建 child run；失败回执反复被拒时要限定步数并延迟恢复，不能永久停在 accepted 却没有可运行 effect。任务取消的 `delegation-task-cancel:<runId>` accepted 回执也只对本代 run 有效，删旧建新后 queued、active 与后代都必须真的写入新停止，同一代重试才幂等，不能把上一代 cancel 当成功。
- `scry_session_interrupt` 的 `reason` 只对 `sessionKey` 生效；`taskId` + `reason` 兼容可取消，但调用方自由文本不会进入任务内部链路或事件/数据库，不要按 reason 字段验收任务取消。
