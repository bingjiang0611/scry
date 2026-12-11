# W32-C 交付明细（配套 W32-C.md）



### 1.1 五个工具与 `scry_capabilities`

- 改动：新增 `src/daemon/mcp/groups/session.ts`（组装配与五个工具的 handler）、`session-tools.ts`（schema 与描述）、
  `session-ports.ts`（读侧与 A 写侧端口）、`session-text.ts`（itemId 与文本分片）、`session-tool-limits.ts`（C 的调用形状上限）、
  `groups/session-source.ts`（SQLite 快照源）、`groups/capabilities.ts`、`groups/tool-result.ts`。
- SHA：`409b9988`（初版）、`c40a0317`（换到 A 的类型与 B 的底座）、`f599b6e4`（最新）。
- 测试名：`src/daemon/mcp/groups/session.test.ts` 26 例；`session-source.test.ts` 6 例；
  `session-entry.test.ts` 4 例（经 B 的 `startMcpBaseServer` + 真实凭据注册表 + 真实 SQLite 走 JSON-RPC）。
- 负向对照：见 §3 与证据 `negative-controls.log`（去掉 `limit ≤ 50` 上限、去掉单页字符预算，两次都让对应用例转红）。
- 验证层级：L0（单测 + 真实 HTTP 端点测试）；**不是** L3 真机。
- 未验证：工具未在真实 daemon 进程里被 Provider 调用过（见 §4）。

### 1.2 分页与上限

- 改动：`read` 的 `limit ≤ 50`（默认 20）、`maxCharsPerItem ≤ 8000`（默认 2000）、单页 20,000 字符预算；
  超长文本返回 `textTruncated` 与 `nextTextOffset`，续读用 `itemId` + `textOffset`（`itemId` 绑定会话，跨会话无效）。
  `list` 的 `limit ≤ 100`（默认 20），游标是 `(ts, sessionKey)` 键集游标，不是 offset。
- SHA：`409b9988`。
- 测试名：`scry_session_read > truncates one item …`、`… continues a truncated item`、`… refuses an itemId minted for another session`、
  `session tool source > pages with an opaque keyset cursor instead of an offset`。
- 负向对照：把 `SESSION_READ_MAX_LIMIT` 改成 100 → `rejects limits above 50 …` 与入口测试的 limit-51 用例同时转红。
- 验证层级：L0。
- 未验证：50 条 × 8000 字符的最坏页只在单测里构造过，没有在真实大会话上跑过。

### 1.3 `wait` 挂在订阅边沿

- 改动：`wait` 只等 `SessionToolSource.waitForChange`（daemon 里由 `SubscribeHub.waitForWake` 提供），
  每次唤醒重读一次快照；超时返回 `{ timedOut: true, next: 'call_again' }`，条件满足返回 `next: 'end_turn'`。
  没有定时器轮询，也没有扫表循环。
- SHA：`409b9988`。
- 测试名：`scry_session_wait > returns on the subscription edge without polling`（断言 `waitForChange` 只被调用 1 次、`readState` 2 次）、
  `… reports a timeout as call_again and never scans on a timer`、
  `session tools through the daemon base server > returns wait when the subscription pushes a change`（真实端点，等 20ms 后推一次边沿）。
- 负向对照：没有单独做（该行为的证据是「调用次数恰好 1」的断言，改成轮询必须改实现才会通过，不是常量）。
- 验证层级：L0。
- 未验证：`SubscribeHub` 的真实提交频率下的唤醒合并（50ms coalesce）没有单独测。

### 1.4 `send` / `interrupt` 只调 A 的接口

- 改动：C 定义 `SessionMessageCommands` 端口，handler 把 `caller` 身份与请求原样交给它，把它的回答原样转成工具结果
  （`accepted` → 结果，`rejected` → `isError` + 固定 `code`）。C 不做任何权限、跳数、上限判断。
- SHA：`409b9988`。
- 测试名：`scry_session_send > hands the caller identity and request to the orchestration core and reports its answer`、
  `… reports the core's rejection with its own code, without deciding anything locally`、
  `scry_session_interrupt > delegates a run interrupt …`、`… passes the session scope through …`。
- 验证层级：L0。
- 未验证：**端口的真实实现还不存在**（A 未合入 agent 命令），目前所有测试都用桩；这是本路最大的未验证项。

### 1.5 合并 A 的类型与 B 的底座

- 改动：合并 `origin/exec/W32-A`（`src/shared/session-messaging.ts`、`session-messaging-limits.ts`，采用 A 的版本）与
  `origin/exec/W32-B`（`base-server.ts`、`session-credential-registry.ts`、`tool-group.ts`、`history.ts`、注入契约）。
  对 B 的契约只做两处必要扩写：`ToolCallContext` 增加 `tool`（一个组五个工具必须知道被调的是哪个），
  `AgentCallerIdentity` 改为 A 的共享类型加 `providerId`（避免同一身份两份定义）。B 的三个测试夹具补上 `grantId`。
- SHA：`f0c9eb55`、`6c56cc53`、`8b246906`、`f599b6e4`。
- 测试名：`src/daemon/mcp/base-server.test.ts`、`tool-group.test.ts`、`history-migration.test.ts`、`session-injection-host.test.ts` 全部通过；
  `session-entry.test.ts` 用 B 的真实底座。
- 验证层级：L0。
- 未验证：三路合并只验到单测层，没有在合并后的 daemon 上跑过一轮。

### 1.6 界面组件与文案

- 改动：`src/shared/session-messaging-ui.ts`（C 自己的类型：出站卡片、来源、授权请求、会话头模型）、
  `src/renderer/constants/session-messaging-copy.ts`（全部可见文案）、
  `SessionMessageSourceBadge.tsx`、`SessionMessageOutboundCard.tsx`（含撤销行）、
  `SessionMessageGrantDialog.tsx`（仅本次 / 本会话允许 / 拒绝）、`SessionMessagingHeader.tsx`（开关 + 停止全部）、
  `session-messaging.css`（只用 token）。
- SHA：`05d0da90`。
- 测试名：`src/renderer/session-messaging-ui.test.tsx` 9 例（来源徽标点开、卡片字段、被拒错误码、三选项与它们各自的后果、
  `role="switch"` 的 `aria-checked`、无待办时「停止全部」不可用）。
- 负向对照：把 `delivery.pending` 的文案改成「已开始」→ `says pending instead of claiming delivery it has not observed` 转红
  （这一条第一次写得太弱，断言与它改的常量同源，已改成断言两种状态必须不同且 pending 卡片不出现「已开始」）。
- 验证层级：L0（`renderToStaticMarkup` 单测）。**外观未在开发版 App 里看过，截图没有。**
- 未验证：组件还没接到真实的会话页面、turn 列表与出站记录上；`design:audit` 与 `ui-contract-check` 未在新文件上跑过。

### 1.7 宿主侧通道：授权、撤销、开关、停止全部（ca2a33ab）

- 改动：`src/daemon/session-messaging-admin.ts` 把每个决定写成一条编排命令（`session_message.grant`、`session_message.revoke`、
  `session.stop_subtasks`），授权因此能重启后仍在，并与其它事件同序；`src/daemon/local-ops/session-messaging.ts` 应答五个通道并在边界
  校验参数；`src/main/daemon-local-ops/queries.ts` 把它们转发给 daemon；`src/preload/session-messaging.ts` 一个方法对应一个通道。
  生成的 IPC 文档把这个命名空间拆进自己的 routing 与 matrix 文件，与 conversation / desktopRemote / workbench 同一做法，
  每个生成文件都留在 20,000 字节以内。
- 测试名：`session-messaging-admin.test.ts`（10 例）、`local-ops/session-messaging.test.ts`（4 例），矩阵计数同步到 205 通道 / 129 行 / 30 个 op。
- 负向对照：把 `once` 改成落持久授权 → `refuses to leave a standing grant for a single-message answer` 转红；
  把开关关闭时的撤销循环改成空列表 → `turning the switch off withdraws every standing grant…` 转红（2 例）。
  两次复原都靠编辑而不是 `git checkout`（文件当时还未跟踪），复原后 14 例全绿。
- 验证层级：L0（单测 + 矩阵测试 14 例全绿 + `tsc` node/web 0 + boundary 192）。
- 未验证：通道没有从开发版 App 真正点过；`once` 只在没有 send 路径时返回 `session_message_once_requires_send_path`。

### 1.8 会话头部一挂上去（fc866c44）

- 改动：`SessionMessagingHeaderContainer.tsx` 读本会话仍有效的授权，渲染开关、「停止全部」和逐条撤销；
  挂进 `ConversationViewBody` 的工具栏。会话键取自 `ConversationPage.projection.sessionKey`，渲染层不猜。
  `grants` 读同时数出「agent 发起、仍在排队或运行」的 run 数，停止全部的提示因此说得出会停掉多少工作。
- 测试名：`session-messaging-header.test.tsx`（2 例，静态渲染证明开关与动作进到页面）、admin / local-ops 夹具补 `pending`。
- 负向对照：本项没有单独的转红对照；夹具缺 `pending` 时 admin 的 `lists only active grants` 直接转红（真实发生过，已修）。
- 验证层级：L0（渲染 + 单测）+ 静态审计：`design:audit` 无发现、`radius-system.test.ts` 通过、`test:shell` PASS。
- 未验证：开发版里点通与截图；授权弹窗与出站卡片仍缺数据源（见 §3.1）。

### 1.9 `wait` 与 `interrupt` 走真实端点（e0811efd）

- 改动：无产品代码改动，只补测试。`session-wiring-wait.test.ts` 经真实 HTTP 端点、真凭证、真 SQLite 投影跑四个用例：
  边沿移动版本号即返回（`timedOut:false`、`next:'end_turn'`、`seq:2`）；安静会话回 `call_again` 且唤醒次数有上限；
  不存在的会话回 `session_not_found` 而不是一直等；`interrupt` 把调用传到 A 并把 A 的结果原样返回。
  「边沿」不是断言桩被调用过：版本号是在唤醒回调里真的改的。
- 负向对照：把边沿等待换成 1ms 定时轮询 → 前两个用例转红（唤醒次数爆炸），复原后 4/4 绿。
- 验证层级：L0+（真端点）。**仍然不是 Provider 在真 daemon 里调用**，那一条要等 dev app / 真机。
- 未验证：真实 `SubscribeHub` 的提交节奏、Provider 进程内的 MCP 调用。

### 1.10 只读评审的四个阻塞项，逐条修掉（7ccedbb7、475dc7af）

评审子代理只报阻塞项，四条都先复现成红再修：

| # | 缺陷 | 红证据 | 修法 |
|---|---|---|---|
| 1 | 会话头首帧就显示「已发出停止」 | `does not claim a stop that was never issued` 断言首帧不含该文案，修复前失败 | 模型加 `stopRequested`，只有停止被接受后才为真；提示按 stopping → stopRequested → 停止说明 → offHint |
| 2 | 开关把「开」当持久状态（错误乐观置位并回写） | `switchIntent` 不存在时该用例直接 TypeError | 新增 `switchIntent()`：「开」只能解释（授权由第一次允许产生），「关」才撤销；开关只显示 daemon 回报 |
| 3 | 关闭开关谎报已完成、吞掉单条撤销失败 | 两条 admin 用例分别拿到 `undefined` 而不是 `credential_release_unavailable` / `partial_revoke` | 缺 `releaseSession`、释放抛错、有撤销被拒，三种都回明确原因 |
| 4 | `wait` 超时却回 `next:'end_turn'` | 版本已动但条件未满足时断言 `call_again`，修复前拿到 `end_turn` | 超时一律 `call_again`（§7）；`session.test.ts` 里钉住旧答案的断言同步改正并写明原因 |

- 验证：`design:audit` 无发现；渲染层 + mcp + local-ops + admin 191 文件 / 1666 例通过。
- 未验证：开关与停止的点击链路仍未在开发版 App 里点过（第 2 条的点击行为只有纯函数与静态渲染证据）。
- 评审另外指出一条**非阻塞**：`capabilities` 不按调用方被授予的组过滤，未获授权的 agent 会看到 `session` 可用。
  修它需要把 granted 组放进 `ToolCallContext`（B 的契约），属跨路改动，未做。

### 1.11 合并 A 的 #297（88c31d5c）与开发版切片

- 合并：`origin/main` 的 `606205f0`（Merge PR #297 from exec/W32-A）并入 `exec/W32-C`，合并提交 `88c31d5c`。
  merge-base `225a2751`，双方自那以后都改过的文件为空，零冲突。合并只删了 A 共享类型里的注释文字（34 行），
  字段一个没少（`hop`、`grantId` 仍在）。`tsc` 两套配置均 0。
- 合并后本路测试：`npx vitest run src/daemon/mcp src/daemon/local-ops src/daemon/session-messaging-admin.test.ts src/renderer src/main/daemon-local-ops scripts/daemon-ipc-matrix.test.ts`
  → 193 文件 / 1688 例通过。`main-import-boundary --strict` reachable=192；`check-staged-file-size` rc=0。
- UI 切片（`scripts/session-messaging-ui-smoke.mjs`，真实组件 + 真实 Electron 窗口 + 临时 HOME/userData + 桩 IPC）：
  五个切片各自点击并截图到本目录 `slice-container.png`、`slice-empty.png`、`slice-dialog.png`、`slice-badge.png`、`slice-card.png`。
  实测输出（不是只看退出码）：
  - container：开关为开、提示「停止由 agent 发起的 2 项工作」；点停止全部后「已发出停止」；撤销记到 `grant-1`。
  - empty：开关为关；点「开」只解释「第一次允许某个会话时会创建授权」，开关仍为关。
  - dialog：标题「允许跨会话消息？」，三选项「仅本次／本会话允许／拒绝」，选中后回传 `once`。
  - badge：「来自「会话 A」的 agent」，点击打开 `sess-a:7`。
  - card：目标会话 B、模式「插话」、跳数 2、「被拒绝，错误码 hop_limit_exceeded」。
- 边界：这套切片证明渲染、状态与点击，IPC 是桩。daemon 那半由端点测试承担。
- 未验证：开发版 App 全壳里的真实数据链路（徽标/出站卡片目前没有真实投影可读，见 §3.1）。

### 1.12 合并后重新核实的两个外部前提（88c31d5c）

- **真实 Codex 跨会话收发仍然做不到**，不是没跑，是链路不存在。证据：
  `rg -n 'startSessionInjectionHost' src --glob '!*.test.ts'` 只命中定义本身
  （`src/daemon/mcp/session-injection-host.ts:57`），生产代码里没有任何调用方。没有注入宿主，
  真 daemon 不会给任何 Provider 挂上 `scry_mcp` 与五个会话工具。这条依赖 B 的宿主接线 + A 的运行归属，
  本路单独无法补齐，列为「需要维护者决定」。
- **`orchestration.session_message.send` 是 A 在 main 上登记的，不是本路新增**（`git show origin/main:scripts/performance-paths.json`
  里已有 2 处命中），但全仓代码里没有任何 `PerformanceTrace('orchestration.session_message.send')`
  ——即该操作名目前没有打点。属于 A 的性能登记与实际打点不一致，本路只记录不修。


### 1.13 全量 vitest 暴露的 13 条失败，逐条修掉（808f2eb5）

9a8e1e2d 上跑 `npx vitest run --reporter=dot`：**5 个文件失败 / 13 条失败**，7439 通过、11 跳过，耗时 456s。
13 条全部归到本路，没有一条是既有失败：

| 文件 | 条数 | 根因 | 修法 |
|---|---|---|---|
| `scripts/performance-path-catalogue.test.ts`、`performance-feedback.test.ts`、`performance-abab.test.ts` | 10 | 我在 `performance-paths.json` 里新增了 `session-messaging` 路径，且 `benchmarks: []`；目录契约要求每条路径都有可执行基准并钉住原顺序 | 删掉这条错误登记（15 条路径复原），新模块仍挂在既有路径的 sources 下，gap 文字保留「跨会话发送没有独立首 token 基准」 |
| `src/main/daemon-channel-gate.test.ts` | 1 | 门禁枚举全部 routing 表，我拆出去的 `daemon-ipc-routing-session-messaging.json` 不在列表里，5 个 `sessionMessaging:*` 通道被当成未登记 | 门禁按 queue 表同样的方式加载这张表 |
| `src/preload/index.test.ts` | 1 | preload 的受审面是一张数据表（`preload-channels.fixture.ts`），5 个新方法没登记 | 按精确通道名补进表里 |

复核：三个性能契约文件 24/24、通道门禁 10/10、preload 边界 20/20，`tsc -p tsconfig.node.json` 干净；
随后在 808f2eb5 上重跑全量（不是重试失败，是修完后的复验）。
