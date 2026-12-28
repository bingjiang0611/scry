# P6 · 会话间消息（第二轮设计：底座、工具、凭据、稳定性）

状态：设计，待维护者批准。第二轮只改文档与 `experiments/`，不写产品代码。
范围：A 会话里的 agent 向 B 会话发消息、读进展、等这一轮结束、打断。用户亲自跨会话发消息由 W30 负责，两者共用 `dispatchMessage`（`dispatch-mode.ts:55`）。
第二轮依据维护者 2026-12-10 的决定：**除 Claude 外全部 Provider 支持**（Codex、Qoder、Pi、OpenCode、Antigravity），并按长期架构落地。原 D1–D8 已被这些决定取代，见 §11。

配套文件：Provider 通道与实测、三路分工、接口签名在 [P6-session-messaging-plan](P6-session-messaging-plan.md)。

## 0. 结论摘要

凭据绑定 Provider 会话，每次调用解析活动 run（§2）；通道、隔离与释放见 §5。工具组注册、故障处理与性能见 §9–10。维护者决定汇总见 §11。

## 1. 内置 MCP 底座

### 1.1 形状

- daemon 进程内一个 HTTP 端点，`127.0.0.1` 随机端口，所有 run 共用；与历史检索同构（`conversation-history-reader.ts:153-199`）。
- 请求校验：`Host` 精确匹配、拒绝带 `Origin`、对凭据做 `timingSafeEqual`、连接数上限 8、请求体上限 32 KiB。
- 超时自设：历史检索服务端是 `requestTimeout: 5000`（`:152`），注入 Codex 的 `tool_timeout_sec` 是 10（`codex-mcp-config.ts:91-92`）。底座给 `session` 组 30s 工具预算、服务端请求超时 35s，不沿用历史检索的 5s。
- 失败语义：底座不可用 → 能力与界面显示 unavailable 及原因，**run 照常继续**；历史检索保持 fail closed（它是输入的一部分）。

### 1.2 与 `scry_history` 的迁移

| 项 | 今天 | 迁移后 |
|---|---|---|
| 服务 / 工具名 | `scry_history` / `scry_thread_read` | 服务 `scry_mcp`，工具名不变 |
| 端点 | 每 run 一个端点 | 端点共用，每 Provider 会话一份凭据 |
| 兼容期 | — | 同时注册 `scry_history` 别名指向同一组，两个发布周期后删除 |

工具名已固化在提示词与既有 smoke（`smoke-history-reader.ts:56`），不改名；服务名合并才能做到「每 Provider 会话注入一次」。

### 1.3 组是唯一的扩展单位

底座不含工具。组声明自己的名称、工具、schema 版本、读/写、上限、各 Provider 可用性（§9）。`tools/list` 按「本次会话获批的组 ∩ 该 Provider 可用的组」过滤；`tools/call` 再核对组与凭据。

## 2. 凭据模型（阻塞项）

### 2.1 为什么不跟 run 走

- 已加载线程状态在池层（`codex-client-pool.ts:155-161`）：第二轮直接复用，不再发 `thread/resume`（`W28-B-evidence.md:100`）。
- 今天的注入是**进程级** `-c mcp_servers=…`（argv）+ env 头值（`codex-mcp-config.ts:69-78,97`）；一个 app-server 可承载多个会话的线程（池键 `codex-client-pool.ts:228`），进程级配置装不下会话级凭据。
- `thread/resume` 只带 `cwd`/权限/模型（`codex-protocol.ts:129-135`），不带 `mcp_servers`；即使成功也不替换线程里已有的配置。
- 所以设计改成 `thread/start` 的线程级 `config`：round 1/2 实测已证明它被接受并真的连上（`round2/codex-reuse/report.json`）。
- 结论：按 run 发的凭据在第二轮被 401，且没有任何回调能让 Provider 换凭据。

### 2.2 会话级凭据

| 规则 | 内容 |
|---|---|
| 绑定 | `{ sessionKey, providerSessionKey, providerId, groups }`，一个 Provider 会话一份 |
| 存储 | 只存 `sha256(credential)`；原文只在签发时交给 Provider 一次 |
| 解析 | 每次调用由服务端解析**当前活动 run**，再核对 run 的权限与跳数（§6、§8） |
| 过期 | 空闲 30 分钟过期；每次成功调用刷新 |
| 撤销 | Provider 会话释放、会话归档/删除、daemon 重启、App 退出 |
| 日志 | 凭据原文不进日志、不进 trace、不进证据文件 |

round 2 实验把这套规则实现成实验脚本并用两轮模拟验证：同一凭据第二轮仍通过、解析到第二轮的 run、库里只有哈希、空闲过期、释放即撤销、重启清空（`round2/session-credential/session-credential.json`，10 项断言全过）。这是服务端语义的实验证明，不是真机两轮回合的证明，后者见 §12。

### 2.3 为什么不能只靠通道

通道保密只防旁观者：同一用户名下的其他进程、Provider 自己写下的报文副本、崩溃转储都绕过它。所以四条同时成立才叫安全：一个凭据只对一个 Provider 会话有效、每次调用服务端核对、任何时刻可撤销、从不落日志。

## 3. 工具面

### 3.1 共同规则

- 五个工具都在 `session` 组；`send` 与 `interrupt` 另需写权限。
- 返回按职责给字段：读类给 `seq`（`orch_event.seq`，单调），写类给 `runId` + `delivery` + `seq`，list 给每行 `revSeq`。
- 错误用固定 `code` + 人话 `message`：`session_not_found`、`target_not_allowed`、`target_workspace_mismatch`、`permission_wider_than_caller`、`cross_provider_permission_unsupported`、`rate_limited`、`hop_limit_exceeded`、`queue_full`、`duplicate_client_request_id`、`orchestration_unavailable`、`invalid_request`。
- 读工具标 `readOnlyHint`，写工具标 `destructiveHint`。

### 3.2 逐工具

| 工具 | 入参 | 返回 | 主要错误 |
|---|---|---|---|
| `scry_session_list` | `scope?`（workspace/all）、`provider?`、`status?[]`、`titleContains?`、`cursor?`、`limit?`（≤100，默认 20） | `sessions[]`：`sessionKey`、`title`、`provider`、`profile`、`cwd`、`activeRunId`、`lastRunOutcome`、`pendingQuestions`、`revSeq`；`nextCursor`、`total` | `invalid_request` |
| `scry_session_read` | `sessionKey`、`view?`（turns/activity）、`afterSeq?`、`beforeSeq?`、`limit?`（≤50，默认 20）、`maxCharsPerItem?`（≤8000，默认 2000）、`itemId?`+`textOffset?` | `session` 摘要、`items[]`（`seq`、`ordinal`、`author`、`origin`、`delivery`、`outcome`、`text`、`textTruncated`、`nextTextOffset`）、`nextSeq`、`hasMore` | `session_not_found` |
| `scry_session_send` | `sessionKey`、`message`、`mode?`（auto/immediate/queue/steer/restart）、`clientRequestId`（必填） | `runId`、`messageId`、`delivery`（started/queued/steered/restarted）、`queuePosition?`、`hop`、`grantId`、`seq` | §3.1 全集 |
| `scry_session_wait` | `sessionKey`、`runId?`、`sinceSeq?`、`timeoutMs?`（默认 20000、上限 25000）、`until?`（turn_settled/session_idle） | `runId`、`state`、`lifecycle`、`seq`、`timedOut`、`next`（call_again/end_turn） | `session_not_found` |
| `scry_session_interrupt` | `sessionKey`、`runId?`、`reason?`（≤500）、`scope?`（run/session） | `runId`、`status`（interrupt_requested/no_active_run/终态）、`seq`、`cancelledRunIds?` | `session_not_found` |

`mode: auto` 是**新增解析层**（`dispatchMessage` 只有四个模式）：目标空闲 → `immediate`；有活动 run 且 Provider `nativeSteer` → `steer`；否则 `queue`。
`scope: 'session'` 清空该会话里 agent 发起、尚在排队的消息并停子任务；`session.stop_subtasks` 今天只收 peer actor（`orchestrator.ts:238`），由 P2 放开。

### 3.3 与 t3 逐项对照

| 项 | t3（ca5da011） | Scry | 判断 |
|---|---|---|---|
| 目标标识 | `threadId` + `environmentId` | `sessionKey` | 不同：单机，无环境链 |
| 列表 | 项目/状态/settled/snoozed/子 agent，含 link、PR、模式 | 工作区/Provider/状态/标题 | 不同：不引入新状态，不写模型名 |
| 读视图 | `messages`/`activity`，位置游标 | `turns`/`activity`，`seq` 游标 | 不同：`orch_event.seq` 是权威顺序 |
| 发送模式 | auto/queue/steer/restart，auto 内部解析 | 四模式同名 + 新解析层 | 一致 |
| 幂等 | `clientRequestId` 可选 | 必填 | 不同：agent 重试更频繁 |
| 等待 | 默认 30s 上限 45s，可等委派与输出 | 默认 20s 上限 25s，边沿触发 | 不同：工具预算 30s 留 5s |
| 打断 | `runId?` + `stop` | `scope: run\|session` | 语义一致，命名不同 |
| 权限上限 | 目标不得比发起方宽 | 同；跨 Provider 只允许最低档 | 不同：档位跨 Provider 语义不同 |
| 凭据 | 网关按线程签 token，进程内登记 | 按 Provider 会话签，服务端解析 run | 一致方向：都跟会话走 |
| 唤醒 | 委派完成唤醒父线程 | 不自动唤醒，留扩展点 | 见 §7 |

## 4. 权限

### 4.1 目标不得比发起方宽

复用已有的 `MODE_RANK`（`antigravity-permissions.ts:57`：`default < auto_accept_edits < auto_review < full_access`），提升为共享纯函数，**不新建第二张序表**。跨 Provider 不比较序，目标只能是该 Provider 的最低档（`default`），否则 `cross_provider_permission_unsupported`。

> **方案 C 覆盖（本轮维护者明确，2026-12-25，见 [P6-rotom-provider](P6-rotom-provider.md) §2/§3）**：上述“跨 Provider 目标只能最低档/`cross_provider_permission_unsupported`”仅适用于 2026-11-19 第一切片草案。方案 C 改为按逐 (Provider, 模式) 有效权限效果表比较（编辑、命令、网络、OS 沙箱），Provider 不同本身不拒绝兼容组合，也不再按全局 rank 映射同名档位；任一列更宽、效果未知或不可比仍拒绝，绝不隐式提权。§4.2 的最低档限制同此覆盖；工作区、授权、撤销与 §6 消息保护不变。

### 4.2 允许范围（维护者已定）

同一工作区；**同一项目的受管 worktree 视为同一工作区**（用项目 id + 受管 worktree 归属判定，不用字符串前缀）。跨 Provider 允许，但目标只能是最低权限档。跨工作区拒绝 `target_workspace_mismatch`，不提供开关。

### 4.3 确认方式（维护者已定）

X 首发给 Y，EventSink 在 orchestration.db（V25）保存原文和期限，立即返回 `awaiting_approval`、`requestId`。同向同对只留一条，重复返回原编号，不换文、不续期。重启保留，不自动投递。

桌面在 X 弹框，未打开标「待确认」；手机和远端只提示「需在桌面确认」。编号与双方必须匹配。「本会话」先建 grant；「仅这次」投递后立即撤销临时 grant。均经 decide 校验 hop、上限和权限，记录 grant_id。提交到 Y 记 `delivered`，不代表执行完成。「拒绝」记 `denied`，10 分钟到期记 `expired`，均不投递。终态不可重放，`scry_session_list` 和 `scry_session_read` 可查。

关闭任一端会拒绝待确认请求、撤销涉及该端的授权，关闭期间拒绝新发送。重新开启不会恢复授权。单独撤销阻止该方向继续发送，调用方关闭再开启后可重新申请。投递检查未通过时，补偿撤销不阻止再次申请。

### 4.4 发起方归属

- agent 身份必须带：`providerSessionKey`、`runId`、`hop`、`grantId`（授权依据）。
- `turn.author = 'agent'`、`origin = 'agent'`（`types.ts:13,15`）；界面、trace、导出都不得显示成用户。
- 注意：`evaluatePreDispatchRecheck` 的 agent 分支（`orchestrator-commands.ts:349-390`）在生产调用点不传那些输入，且 `decide()` 更早就拒 agent actor（`orchestrator.ts:69`）。这条由 P1 接线。

## 5. 五个 Provider 的凭据落点

通道分档（维护者已定）：argv 永远不进；内存优先，其次本用户可读 env 或私有 0600（释放即删）。**草案比现行更严**：Codex 异常形状 header 与 stdio `env`、Qoder 含 `tools` 的配置今天仍 inline 进 argv（`codex-mcp-config.ts:69-78`、`codex-stdio-env.ts:68-78`、`qoder-launch.ts:127-128`），B 路必须关掉。

| Provider | 通道 | 档位 | 凭据怎么落到单个会话 |
|---|---|---|---|
| Codex | `thread/start` 的线程级 `config`（`mcp_servers.<name>.url` + `http_headers`）；今天是进程级 `-c mcp_servers=` + env 头值，异常形状仍 inline 进 argv | 一（内存） | 线程 = 会话：每个会话一个线程，配置随线程；同一 app-server 可承载多个会话，所以不能停在进程级 |
| Antigravity | ACP `session/new` 的 `mcpServers` | 一（内存） | ACP 会话 = Provider 会话，报文随会话 |
| Qoder | SDK 进程内 `type:'sdk'`（以后）；当前 `--mcp-config` 0600 文件（含 `tools` 的配置今天仍走 SDK inline，凭据进 argv） | 一 → 二 | 每个 query 一份配置；文件随进程删除 |
| Pi | `--extension <path>`（路径不是秘密）+ 环境变量 `SCRY_HISTORY_READER_*` 同款通道 | 二（env） | 扩展在进程启动时读 env；**有历史检索时进程不复用**（`pi-run.ts:67-69`），所以通道天然按会话 |
| OpenCode | `OPENCODE_CONFIG` 指向 0600 文件 | 二（文件） | **共享 server 装不下会话级凭据**，见 §5.4 |

### 5.4 OpenCode 的共享进程问题

OpenCode 的 MCP 配置写在 server 启动时的配置文件里，server 按 cwd 池化（`opencode-server.ts:354`、`:486-508`；`opencode-server-pool.ts:111-120`）。两个会话同 cwd 会共用一个 server 和一份配置，凭据无法只对一个会话有效。三个方案：

| 方案 | 做法 | 代价 | 判断 |
|---|---|---|---|
| 按会话起 server | 池键加入 sessionKey | 每会话一份进程与端口，冷启动延迟与内存翻倍 | 推荐：语义正确，代价可测 |
| 配置热重载 | 改配置后让 server 重读 | OpenCode 是否支持未知；若重启则等价于上一行 | 不推荐：依赖未验证行为 |
| 底座侧代理 | 配置里放固定本地代理 URL，代理按请求体判会话 | 请求体不带会话身份，代理无法区分 | 不可行 |

结论：OpenCode 走「按会话起 server」，并在实现期用现有 server 启动基准测一次每会话增量（内存、首 token）。这是实验未验证项（本机无 `opencode` 可执行文件）。

## 6. 防循环与上限（维护者已定：保守值 + 集中常量 + 计数）

| 项 | 值 | 超限处理 |
|---|---|---|
| 跳数 `hop` | ≤3（用户发起为 0） | 拒绝 `hop_limit_exceeded` |
| 每 (发起→目标) 对 | 6 条 / 60s | 拒绝 `rate_limited` + `retryAfterMs` |
| 每发起 run | 20 条 | 拒绝 `rate_limited` |
| 每目标会话排队中 agent 消息 | 3 条 | 拒绝 `queue_full` |
| 每工作区 | 60 条 / 10min | 拒绝 `rate_limited` |

- 数值集中在 `src/shared/session-messaging-limits.ts` 一处常量，测试与界面读同一份。
- 每次触发上限都加一个可观测计数（`session_messaging.limit_hit{kind,provider}`），方便以后调值；计数与拒绝原因同源，不各算一套。
- 没有静默丢弃分支。

## 7. 等待与唤醒

`scry_session_wait` 挂在 `orch_event` 的订阅推送上（EventSink → subscribe-hub），不轮询、不扫表。触发条件：`run.lifecycle`、`session.active_run_id`、`pending_questions` 任一变化；`sinceSeq` 后的第一个边沿返回；超时返回 `timedOut` + `next: 'call_again'`。

**不自动唤醒**（维护者已定），但保留扩展点：会话对上有 `wakeOnReply` 字段（默认 false），今天不读；以后开启时由同一订阅在边沿上投递一条系统消息，而不是让 B 直接调用 A 的工具。

## 8. 审计与界面

- **B 里**：turn 带来源徽标「来自 <A 标题> 的 agent」，点开跳到 A 的出站卡片；trace 上 `origin: 'agent'`。
- **A 里**：出站卡片显示目标、模式、`delivery`、`runId`、`hop`、被拒时的 `code`；等待卡片显示已等时长。
- **一键停**：会话头部「跨会话消息」开关，关闭 = 撤销该会话全部凭据 + 清空其 agent 来源的排队 + 拒绝后续；另有「停止全部」，复用 `session.stop_subtasks`（需 P2 放开 actor）。

## 9. 扩展性：工具组注册接口

新增一组只加一个模块，不改注入与凭据代码。

```ts
export type ToolGroupId = 'history.read' | 'session' | 'capabilities' | (string & {})
export interface ToolGroupLimits { perRun: number; perMinute: number; maxConcurrent: number; timeoutMs: number }
export interface ToolGroup {
  id: ToolGroupId
  schemaVersion: number                       // 工具 schema 的版本，写进 tools/list 的 _meta
  access: 'read' | 'write'
  tools: readonly McpToolDefinition[]          // name/description/inputSchema/annotations
  limits: ToolGroupLimits
  providers: Readonly<Partial<Record<ProviderId, 'available' | 'unavailable'>>>
  handle(call: ToolCallContext): Promise<ToolResult>
}
export function registerToolGroup(group: ToolGroup): void
export function toolGroupsFor(input: { granted: readonly ToolGroupId[]; providerId: ProviderId }): readonly ToolGroup[]
```

约束：组不接触凭据（底座在调用前已完成认证与 run 解析）；组不写库（写操作提交编排命令，由 A 的 EventSink 落盘）；组不感知 Provider（Provider 差异在注入层解决）。

## 10. 稳定性与性能

### 10.1 稳定性

| 场景 | 行为 |
|---|---|
| 底座不可用 / 端口未起 | 能力显示 unavailable 及原因；run 照常；工具调用返回 `orchestration_unavailable` |
| 超时与背压 | 服务端请求超时 35s、连接数 8、请求体 32 KiB、每租并发上限、组级 `timeoutMs` |
| 写操作幂等 | `clientRequestId` 必填，命令 receipt 去重（P4 已有 `duplicate` 分支） |
| daemon 重启 | 凭据全失效（内存注册表），Provider 会话重建后重新签发；授权存 DB，仍在 |
| Provider 会话释放 | 撤销该会话凭据；排队中的 agent 消息按 `queue_full`/拒绝记录说明，不静默丢 |
| App 退出 | 关闭端点、撤销全部凭据、删除 0600 文件 |
| 所有写入 | 一律提交编排命令，经 EventSink 事务写入；不新增 JSON 状态文件 |

### 10.2 性能

- **不用时零首 token 开销**：注入只在 Provider 会话启动时加一条 MCP 配置，底座不主动连接 Provider、不预热、不做额度查询；`tools/list` 的组装按组懒加载。
- **登记门禁**：新路径写进 `scripts/performance-paths.json`（新 `id`，命中注入、tools/list、send、wait 四条操作），并纳入现有首 token 门禁（`P3-s1-absolute-cap.md`：P95 ≤ 200 ms、P50 ≤ 150 ms）与 P4 提交预算；不达标不合并。
- **wait 走订阅**：不轮询、不定时扫表。
- **read 分页**：`limit` ≤50、`maxCharsPerItem` ≤8000、单页字符预算固定，超长文本用 `itemId`+`textOffset` 续读。

## 11. 维护者决定（2026-12-10，取代原 D1–D8）

| # | 决定 | 落地位置 |
|---|---|---|
| M1 | 除 Claude 外全部 Provider 支持 | §5 五行都有通道与档位 |
| M2 | 凭据跟 Provider 会话走，不跟 run 走；哈希存储、调用时解析 run、空闲过期、释放/重启撤销 | §2 |
| M3 | 通道分档：argv 永不进；内存优先；其次本用户可读 env 或 0600；释放即删 | §5 |
| M4 | 安全四条件：一个凭据一个会话、每次核对、可撤销、不落日志 | §2.3 |
| M5 | 确认：每对会话首次一次，可撤销，默认拒绝，存 orchestration.db 经 EventSink | §4.3 |
| M6 | 范围：同工作区（含同项目受管 worktree）；跨 Provider 目标只能最低档 | §4.2 |
| M7 | 不自动唤醒，留会话对扩展点 | §7 |
| M8 | 上限用保守值、集中常量、每次触发计数 | §6 |
| M9 | 第一批工具：历史检索（迁入底座、旧名别名）、`scry_session_*` 五个、`scry_capabilities` | §1.2、§3 |
| M10 | 放开 agent 发起命令；身份带 Provider 会话、run、跳数、授权依据；过权限上限、留审计 | §4.4、§12 |

## 12. 未解决与限制

逐条原因与重跑命令在 plan 文件 §1.2 与 §5，这里只留结论：

- Codex 两轮真机、Antigravity 端到端、Qoder 工具加载、OpenCode 每会话 server 成本、Pi 真机复用行为，五项均未验证。
- 前两项与 Qoder 同一原因：临时 HOME 无登录态，而规则禁止复制真实凭据；这是实现期必补的一次 L3 验证，不是设计缺口。
- 会话级凭据的服务端语义由实验脚本证明（§2.2），不是真机两轮回合。
- 上限数值与排期为估算。
