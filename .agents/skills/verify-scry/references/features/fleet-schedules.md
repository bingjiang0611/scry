# 定时任务与通知（Fleet）

## Sub-features

- 定时计划：列表、创建、编辑（触发、工作区、模型、权限上限、依赖）、暂停/恢复、删除；计划带 revision，写操作按 `clientRequestId` 幂等。
- 触发方式：一次（`once`）、固定间隔（`interval`，最小 1 秒）、五字段 cron（带时区）；恢复或改触发后从当前时间重新计算下次运行，不补跑错过的触发。
- 手动运行与历史：按计划手动触发一次、显式停止运行中 run、查看运行历史与状态；暂停和删除不会停止已经启动的 run，删除后不能再启动新 run。
- 通知中心：会话内通知列表、未读计数和标记已读；通知归档在删除计划后仍可读取。
- iOS：ScryRemote 的 Fleet 列表、编辑器、历史、会话与通知界面，以及 APNs 推送注册（Swift 侧已接线，推送服务端与路由未在本轮集成验证）。

## How to get to it (user POV)

- 桌面侧栏 Fleet 入口：查看计划与运行会话，点计划卡片编辑，点「新建计划」填写触发、提示词、工作区、模型和通知策略；在计划卡片上暂停、恢复、手动运行、停止或删除。
- 侧栏通知中心入口：查看未读通知、标记已读。
- 设置或通知策略里配置失败/完成时是否进通知中心。
- iOS：连接已配对宿主后打开 Fleet 页签，查看和编辑计划、历史、会话与通知；推送需宿主配置 APNs 并重新 opt-in 签名。
- 内置 MCP（Agent）：`scry_mcp` 提供 `scry_schedule_create/list/get/update/delete/run/history/stop`、`scry_machine_list/status/workspaces/providers/select`、`scry_session_create` 和 `scry_schedule_notify`。示例：`scry_schedule_create({"clientRequestId":"nightly-1","draft":{"name":"夜间检查","prompt":"跑夜间检查","trigger":{"kind":"cron","expression":"0 2 * * *","timezone":"Asia/Shanghai"},"workspace":{"kind":"git_repo","repository":"github.com/example/repo"},"models":{"preferred":{"provider":"claude","model":"claude-sonnet-4"},"fallbacks":[]},"strict":false}})`、`scry_machine_select({"placement":{"mode":"auto"}})`、`scry_schedule_run({"scheduleId":"<id>","clientRequestId":"manual-1"})`、`scry_schedule_history({"scheduleId":"<id>"})`、`scry_schedule_notify({"summary":"检查完成"})`（仅 `notification.policy:"agent"` 的计划运行内可用）。

## 怎么验证

- 单测（Node 24）：`npx vitest run src/shared/fleet.test.ts src/shared/fleet-clock.test.ts src/daemon/fleet-store.test.ts src/daemon/fleet-service-atomic.test.ts src/daemon/fleet-service-scheduler.test.ts src/daemon/fleet-runtime.test.ts src/daemon/fleet-router.test.ts src/daemon/fleet-transport.test.ts src/daemon/host-process-fleet.test.ts src/daemon/host-process-fleet-real.test.ts src/daemon/host-process-fleet-mcp.test.ts src/daemon/mcp/fleet-injection.test.ts src/daemon/mcp/groups/fleet.test.ts --maxWorkers=1`。默认 Node 22 可能报 `better-sqlite3` ABI 137/127。
- 桌面 Fleet UI smoke（Node 22）：`node scripts/fleet-schedule-smoke.mjs`。脚本启动隔离的 smoke-Provider 测试实例，从侧栏创建未来一次计划并暂停、编辑、恢复、重启回读、删除；核对 `fleet.sqlite` 状态且 `runCount=0`，全程不触发执行。
- 真实 host 单元测试（Node 24）：`src/daemon/host-process-fleet-real.test.ts` 经 `createDaemonHostProcess`、真实 SQLite/orchestrator/outbox 与 smoke Provider，在隔离实例里先验证 `machine.list`、`schedule.create` 落库和重启 daemon 后 `schedule.list` 仍可读；再验证到时触发的 `once` 计划 dispatch 到 Provider、Provider 失败记为失败、重启后不重复投递，并核对 `session.read` 读回用户提示与精确助手正文（不含工具结果/凭据）、重启后仍可读。对未归档正文的旧会话，`session.read` 只返回预览，不重复拼接 prompt。
- 定时 MCP 通知（Node 24）：`src/daemon/host-process-fleet-mcp.test.ts` 经真实 daemon 内置 `scry_mcp` 端点验证计划运行成功调用 `scry_schedule_notify` 且只记一条通知；普通会话、非 `agent` 通知策略及停止运行后的凭据均被拒绝。
- 渲染层：`npx vitest run src/renderer/fleet-form.test.ts src/renderer/fleet-store.test.ts src/renderer/components/FleetView.test.tsx --maxWorkers=1`。
- 机器配对 CLI：`scry-host fleet-pair/join/approve/status/forget`（见 `docs/agent/fleet-peer-pairing.md`）；测试里若 shell 带 `SCRY_HOST_CHILD` 需先 `env -u SCRY_HOST_CHILD -u SCRY_DAEMON_LAUNCHED_BY -u SCRY_DAEMON_STARTED_BY`，否则 CLI 会按「Agent 子进程」拒绝执行。
- 真实用户环境 App（未验收）：自动化 smoke 只覆盖隔离实例的未来计划管理；真实用户数据下的创建、执行、通知交互仍未验收。可用 `./bin/scry-dev app start --provider smoke --home empty` 启动 test 实例按侧栏路径手工核对。
- iOS 与推送：Swift 单测（`experiments/remote-g0/swift`）与真机推送未在本轮运行；unit 里 APNs HTTP 200 只记为 `accepted`，不是设备已收到。

## Gotchas

- 暂停/删除不停止已启动的 run；只有显式停止才停止，别把 pause/delete 当成停止证明。
- `strict:false` 用 `available` 认领：连通成员确认即可，单机也可执行；`strict:true` 用 `strict`：需要固定机器快照的过半确认，离线成员只减少票数、不降低门槛，也不靠超时重新分配。运行一旦开始派发，结果未知时保留 `unknown` 并先查历史或等待对账，不会自动重发，不要把它当作可安全重试。
- 计划创建/更新在一个 SQLite 事务内写计划、nextRunAt、回执和变更日志；失效注入失败后应完全回滚。跨过触发时间或计划已推进/暂停/删除后重放旧 `clientRequestId`，只返回原回执，不改当前状态。
- 修改触发或恢复计划会让 revision 加 1（不再是两次提交的 +2）；测试按单事务 revision 断言。
- 权限上限在创建时按可信 caller 记录，后续更新/删除受该上限约束；幂等哈希包含可信 caller 与稳定请求，不包含重试时的当前时间。
- 三个认证 op 已分开：`fleet`（iPhone）、`fleetPush`（推送绑定）、`fleetPeer`（机间转发）；remote 关闭时不启动 `FleetTransport` 出站连接，单机调度仍在本地运行。
- 真实机器/真实 Provider、多机实机配对与分发、真实用户环境 App 交互和 APNs 真机推送尚未端到端验收；自动化 smoke 与 host/MCP 测试只验证隔离实例和 smoke Provider。当前已验证 `session.read` 可读回精确助手正文及 MCP 通知成功；不要据此宣称真实端到端可用，真实 Provider 的会话/归档读取与真机推送仍未验证。
