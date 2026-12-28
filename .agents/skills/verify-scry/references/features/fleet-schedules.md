# 定时任务与通知（Fleet）

## Sub-features

- 定时计划：列表、创建、编辑（触发、工作区、模型、权限上限、依赖）、暂停/恢复、删除；计划带 revision，写操作按 `clientRequestId` 幂等。
- 触发方式：一次（`once`）、固定间隔（`interval`，最小 1 秒）、五字段 cron（带时区）；恢复或改触发后从当前时间重新计算下次运行，不补跑错过的触发。
- 定时任务与对话共用 Provider 列表。Rotom 和 Pi 各走自己的默认 Profile，额度不可读时不猜。当前授权不支持的档位不能启动会话，也不能自行升级为完全访问。
- 手机和桌面在保存或恢复计划时就会检查首选和备用模型所需权限。当前桌面端使用默认权限，Pi 和 Rotom 需要完全访问。手机权限来自配对主机，不能改写桌面计划的授权。
- 手动运行与历史：按计划运行、查看结果、刷新进度或明确停止。操作被受理时仍显示运行中，主机确认终态后再显示结束或已停止。结果未知时不自动重发。 旧计划因模型权限不符被明确拒绝时，直接提示更换模型。只有结果没确认时才提示刷新历史。
- 通知中心：会话内通知列表、未读计数和标记已读；通知归档在删除计划后仍可读取。
- iOS：ScryRemote 的 Fleet 列表、编辑器、历史、会话与通知界面，以及 APNs 推送注册（Swift 侧已接线，推送服务端与路由未在本轮集成验证）。

## How to get to it (user POV)

- 桌面工作台抽屉内的 Fleet 入口：查看计划与运行会话，点计划卡片编辑，点「新建计划」填写触发、提示词、工作区、模型和通知策略；在计划卡片上暂停、恢复、手动运行、停止或删除。
- 侧栏通知中心入口：查看未读通知、标记已读。
- 设置或通知策略里配置失败/完成时是否进通知中心。
- iOS：连接已配对宿主后打开 Fleet 页签，查看和编辑计划、历史、会话与通知；推送需宿主配置 APNs 并重新 opt-in 签名。
- 内置 MCP（Agent）：`scry_mcp` 提供 `scry_schedule_create/list/get/update/delete/run/history/stop`、`scry_machine_list/status/workspaces/providers/select`、`scry_session_create` 和 `scry_schedule_notify`。示例：`scry_schedule_create({"clientRequestId":"nightly-1","draft":{"name":"夜间检查","prompt":"跑夜间检查","trigger":{"kind":"cron","expression":"0 2 * * *","timezone":"Asia/Shanghai"},"workspace":{"kind":"git_repo","repository":"github.com/example/repo"},"models":{"preferred":{"provider":"claude","model":"claude-sonnet-4"},"fallbacks":[]},"strict":false}})`、`scry_machine_select({"placement":{"mode":"auto"}})`、`scry_schedule_run({"scheduleId":"<id>","clientRequestId":"manual-1"})`、`scry_schedule_history({"scheduleId":"<id>"})`、`scry_schedule_notify({"summary":"检查完成"})`（仅 `notification.policy:"agent"` 的计划运行内可用）。

## 怎么验证

- 计划创建后若丢失响应，同一会话切换 Provider 再试仍能读回同一份回执。无效调用方、改写请求和越权的新建均被拒绝，见 `fleet-service-atomic.test.ts`。
- 连接配对主机后先断开，未过期时暂时故障保留待确认邀请。到达过期宽限期后应清理邀请并停止轮询，不能影响更新的邀请。见 `src/daemon/fleet-transport.test.ts` 的隔离 TLS 检查。
- 列出计划会话时核对本地工作区目录边界。主机已确认运行结束时，旧缓存不得重新显示运行中。

- iOS 翻页时发出停止请求。旧页晚于停止回执返回时，运行行和通知仍应显示已请求停止，旧页补充的会话链接仍可用。只有主机确认终态后才清除等待标记。`fleet-provider-refresh.py` 包含这个顺序。
- 用 `python3 -B apps/ios/Checks/fleet-push-isolation.py` 核对 DEBUG 预览和离线自测不会读取推送配置、访问凭据或向主机撤销注册。正常启动和传输探针仍按配对状态处理。此检查使用内存替身，不连接 APNs。
- 手机暂停计划后丢失回执，在 Mac 恢复计划。手机重试原请求时，只用回执确认操作，重新读取当前筛选列表。核对消息不会误报暂停，重试期间换主机或解除配对也不会污染新列表。用 `fleet-provider-refresh.py` 同时复查已读超过 100 条时的分批确认、空页补读和编辑器预检范围。
- 用 `python3 -B apps/ios/Checks/fleet-editor.py` 检查单次计划默认一小时后执行。新建或改选已过期的时间会被拦截。已完成的计划保留历史、手动运行和删除，隐藏编辑、暂停和恢复。
- `FleetScheduleUITests` 使用仅在 DEBUG 预览中启用的内存传输。在模拟器点暂停、重试后应看到 Mac 更新后的任务名称和可暂停状态。已结束的任务不再提供编辑、暂停和恢复。

- 单测（Node 24）：`npx vitest run src/shared/fleet.test.ts src/shared/fleet-clock.test.ts src/daemon/fleet-store.test.ts src/daemon/fleet-service-atomic.test.ts src/daemon/fleet-service-scheduler.test.ts src/daemon/fleet-runtime.test.ts src/daemon/fleet-router.test.ts src/daemon/fleet-transport.test.ts src/daemon/host-process-fleet.test.ts src/daemon/host-process-fleet-real.test.ts src/daemon/host-process-fleet-mcp.test.ts src/daemon/mcp/fleet-injection.test.ts src/daemon/mcp/groups/fleet.test.ts --maxWorkers=1`。默认 Node 22 可能报 `better-sqlite3` ABI 137/127。
- 桌面 Fleet UI smoke（Node 22）用 `node scripts/fleet-schedule-smoke.mjs --manual`。在隔离 Electron 实例创建未来计划、暂停、编辑、恢复、重启回读并删除。复制已过期的单次计划时，焦点应落在时间输入框，改为未来时间后才创建副本。核对 `fleet.sqlite` 没有提前执行。另一计划手动运行先遇到工作区错误，编辑后再运行，刷新历史并核对仅一次 smoke Provider 调用及助手正文。
- 已完成计划保留手动运行、复制、历史和删除，不再提供编辑。删掉当前筛选下首屏最后一项后，如果还有下一页，应自动补读。若补读失败，重试不能让已删除项目重新出现。
- 真实 host 单元测试（Node 24）：`src/daemon/host-process-fleet-real.test.ts` 经 `createDaemonHostProcess`、真实 SQLite/orchestrator/outbox 与 smoke Provider，在隔离实例里先验证 `machine.list`、`schedule.create` 落库和重启 daemon 后 `schedule.list` 仍可读；再验证到时触发的 `once` 计划 dispatch 到 Provider、Provider 失败记为失败、重启后不重复投递，并核对 `session.read` 读回用户提示与精确助手正文（不含工具结果/凭据）、重启后仍可读。对未归档正文的旧会话，`session.read` 只返回预览，不重复拼接 prompt。
- 定时 MCP 通知（Node 24）：`src/daemon/host-process-fleet-mcp.test.ts` 经真实 daemon 内置 `scry_mcp` 端点验证计划运行成功调用 `scry_schedule_notify` 且只记一条通知；普通会话、非 `agent` 通知策略及停止运行后的凭据均被拒绝。
- 运行 `src/daemon/fleet-trust.test.ts`。让信任记录写入失败，检查执行记录一起回滚。用同一请求恢复，修改工作区配置后重启，原执行必须被拒绝。
- 在 `fleet-host-adapter.test.ts` 和 `fleet-runtime.test.ts` 核对 Pi 和 Rotom 的首轮会话。只有执行机能在已授权工作区查询默认 Profile。确认上游唯一后才可建档并发出一次首轮请求。上游重名、不可用或认证占用时拒绝启动，重试沿用原选择。
- 渲染层：`npx vitest run src/renderer/fleet-form.test.ts src/renderer/fleet-store.test.ts src/renderer/components/FleetView.test.tsx --maxWorkers=1`。 测试中重置状态后再返回旧请求，核对新会话列表、详情和入口仍保留。
- 机器配对 CLI：`scry-host fleet-pair/join/approve/status/forget`（见 `docs/agent/fleet-peer-pairing.md`）；测试里若 shell 带 `SCRY_HOST_CHILD` 需先 `env -u SCRY_HOST_CHILD -u SCRY_DAEMON_LAUNCHED_BY -u SCRY_DAEMON_STARTED_BY`，否则 CLI 会按「Agent 子进程」拒绝执行。
- 真实用户环境 App（未验收）：自动化 smoke 只覆盖隔离实例的未来计划管理；真实用户数据下的创建、执行、通知交互仍未验收。可用 `./bin/scry-dev app start --provider smoke --home empty` 启动 test 实例按侧栏路径手工核对。
- 用 `python3 -B apps/ios/Checks/fleet-provider-refresh.py` 驱动实际 FleetStore 和受控传输，核对手动运行丢回执、停止未确认、错误运行 ID 和历史刷新。`swift test --package-path experiments/remote-g0/swift --filter Fleet` 覆盖传输状态。APNs 受理不能证明设备收到通知。

## Gotchas

- 旧计划可以保存长模型名，但执行通道只接收最多 128 个 UTF-16 码元。用 `host-process-fleet-real.test.ts` 核对超长首选在创建会话前被拒绝、合法备用模型只执行一次。已受理的请求仍按原始回执去重，不能截断模型名或按新模型重发。

- 新建和跨机续发都在受理事务内保存仓库配置校验基线。重放原请求不能用新配置覆盖旧基线。立即拒绝时也按首轮回执找回执行 ID 和失败原因，不凭会话是否仍在运行判断。 在尚未开始执行时就被拒绝的首轮，核对首次答复和历史均为失败，开始时间为空，错误码保留且不显示原始路径。
- 在原首轮已受理、执行机回写执行 ID 前中断。重启两份数据库后用原身份核对状态和停止，主机必须找回原执行。身份、权限或回执不匹配时保留未知，不能再启动一次。
- 发起 Agent 的 Provider 和权限取自当前活动运行。创建、修改和手动运行时逐个核对首选和备用模型的实际权限效果。旧客户端缺少来源证明的跨机新建及续发请求应被拒绝。旧版计划只保留创建会话与权限档位，不能据此反推创建时的 Provider。 同身份重试已受理请求时，先核对回执。修改模型或删除计划不能触发重发。
- 在一台目标机器上并发提交相同请求 ID。只有同一调用方、相同参数和权限可以共用结果。内容或权限不一致时立即报冲突，不能向目标发送第二份。
- 暂停、删除不会停止已启动的运行。短暂休眠后跳过中间已过期的周期，正好到点的下一次保留。排队只保留最近一次，调度器自己推进计划后仍可启动，用户编辑过的计划不能用旧排队项执行新内容。
- 用间隔和 cron 时钟验证长时间休眠后恰好到点的时段也只派发一次。跨机同步时，计划未到或分组不一致不得写入运行和触发记录。计划到达后重放同一条记录可生效。复用运行编号、触发编号都不能改写另一组的历史。定时触发须匹配时段，依赖触发按上游运行集合认定同一次成功，允许各机观察时间不同。
- 三机中有一台暂未获准时，不能提前保存依赖它投票的计划或运行。补齐成员后，向任一方向同步均能取回先前完成的运行，旧请求的迟到响应不能跳过这次回读。
- 在 `fleet-scheduler-core.test.ts` 和 `fleet-runtime.test.ts` 注入启动读库失败和重新设置定时器时的读取错误。核对首次失败可见，恢复后同一时刻只投递一次，停止服务时取消尚未完成的恢复。
- 在自动恢复等待选机或远端回执时停机。尚未派发的计划应保留原版本，重启后只执行一次。已经派发的请求应保存真实回执，停机期间不能改投备用机器。
- 双机恢复时，在选机和启动请求抵达前分别同步待执行、启动中记录。观察机不能提前推进计划。主机重启时仅等待已批准的首次自动连接，连接成功后在原迟到窗口内派发一次。确认离线或错过窗口都应明确失败。禁用远程时仍不发起连接。
- 未认领的到期计划要在首连结束后再按原选举规则投票。分别核对严格与可用模式。依赖触发应先保存发生记录，等待首连不消耗认领重试次数。
- 只有手动发起机派发。原发起端或持有执行凭据的目标机可核对状态，其他机器不改结果。原主机同调用方、同参数和原请求 ID 重试运行或停止时回读状态，明确再试须用新 ID。旧 iPhone 回执无法核对设备时拒绝重用。 若发起机已离线，执行机可凭匹配的启动回执找回本机已启动的会话，即使同步状态仍为等待或启动中。
- `strict:false` 用 `available` 认领：连通成员确认即可，单机也可执行；`strict:true` 用 `strict`：需要固定机器快照的过半确认，离线成员只减少票数、不降低门槛，也不靠超时重新分配。运行一旦开始派发，结果未知时保留 `unknown` 并先查历史或等待对账，不会自动重发，不要把它当作可安全重试。
- 手动回执按计划、请求、来源和触发方式核对。保存其他计划不能抹掉手动运行反馈，列表刷新仍需核对原请求。刷新列表、翻页、回包迟到后，已确认的终态不回退。同计划的定时执行不能替代手机或桌面手动请求的结果。
- 从历史第二页停止手动运行，即使首页已没有这次运行或刷新失败，提示也应保留主机已确认的状态。只受理停止时不能提前显示已停止。旧页面和其他主机的回复不得覆盖当前请求。
- 主机已受理停止时，列表顶部和历史行都提示等待确认。切走后返回计划页，原来未完成的暂停或复制回包不得覆盖后来出现的停止错误。
- 执行机补传会话信息时，若同一次运行仍未结束且缺少停止标记，保留发起机已经收到的停止确认请求。收到终态后再清除等待提示。
- 同一主机、同一计划的手动启动尚未返回时再次触发，只发一个请求并共享回执。处理结束后再次手动触发使用新编号，不同主机和计划互不占用。
- 计划创建/更新在一个 SQLite 事务内写计划、nextRunAt、回执和变更日志；失效注入失败后应完全回滚。跨过触发时间或计划已推进/暂停/删除后重放旧 `clientRequestId`，只返回原回执，不改当前状态。
- 修改触发或恢复计划会让 revision 加 1（不再是两次提交的 +2）；测试按单事务 revision 断言。
- 权限上限在创建时按可信 caller 记录，后续更新/删除受该上限约束；幂等哈希包含可信 caller 与稳定请求，不包含重试时的当前时间。
- 三个认证 op 已分开：`fleet`（iPhone）、`fleetPush`（推送绑定）、`fleetPeer`（机间转发）；remote 关闭时不启动 `FleetTransport` 出站连接，单机调度仍在本地运行。
- 真实机器/真实 Provider、多机实机配对与分发、真实用户环境 App 交互和 APNs 真机推送尚未端到端验收；自动化 smoke 与 host/MCP 测试只验证隔离实例和 smoke Provider。当前已验证 `session.read` 可读回精确助手正文及 MCP 通知成功；不要据此宣称真实端到端可用，真实 Provider 的会话/归档读取与真机推送仍未验证。
