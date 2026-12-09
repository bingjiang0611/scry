# P6 · 会话间消息与内置 MCP 底座（W31 第一阶段）

状态：设计 + Provider 实测，待维护者批准。本阶段不改 `src/`，不实现。
范围：A 会话里的 agent 向 B 会话发消息、读进展、等这一轮结束、打断。用户亲自跨会话发消息由 W30 负责，两者共用 `dispatchMessage`（`src/host-runtime/orchestration/dispatch-mode.ts:55`）。

## 0. 结论摘要

1. 一个 daemon 侧 MCP 服务承载全部 Scry 工具组，每 run 注入一次；今天的 `scry_history` 成为第一组。
2. Codex 实测成立：`thread/start` 的线程级 `config` 接受 `mcp_servers` 与 `http_headers`，token 不在 argv 与环境变量；Qoder 静态确认走 SDK 进程内 MCP。
3. Pi、OpenCode 按草案规则不可用；Antigravity 已在历史检索上线，本次未端到端复验。
4. **两个前置阻塞**：`decide()` 拒一切 agent actor（`orchestrator.ts:69`）；`session.stop_subtasks` 只收 peer actor（`:239`）。§9 列为前置 P1/P2。
5. 草案 §3.2 只写「凭据不进 argv 与环境变量」，没提配置文件，本设计按原文核对，文件与报文单列 D1。

## 1. 内置 MCP 底座

### 1.1 形状

- **位置**：daemon 进程内一个 HTTP 端点，所有 run 共用，与历史检索同构（`conversation-history-reader.ts:153-199`）。
- **每 run 一份凭据**：`randomBytes(32)` + `timingSafeEqual`、`Host` 精确匹配、拒 `Origin`、连接数 8。
- **超时不自带**：历史检索服务端 `requestTimeout: 5000`（`:152`），注入 Codex 的 `tool_timeout_sec` 是 10（`codex-mcp-config.ts:91-92`）。底座要自设请求超时（≥35s）并给 `session` 组 30s 工具预算。
- **按 run 授权组**：token 绑定 `{ runId, sessionKey, cwd, providerId, groups[] }`，`tools/list` 只列获批组，`tools/call` 再核组与 run 存活。
- **租约**：与 run 同寿命；终态、`run.stop`、会话归档、App 退出即撤销。
- **名称冲突**：与仓库 MCP 重名时拒绝投递（`codex-mcp-config.ts:90`、`claude.ts:243`）。
- **失败语义**：底座不可用 → 显示 unavailable 及原因，父 run 照常继续；历史检索相反，是输入，fail closed。

### 1.2 与 `scry_history` 的迁移

| 项 | 今天 | 迁移后 |
|---|---|---|
| 服务 / 工具名 | `scry_history` / `scry_thread_read` | 服务 `scry_mcp`，工具名不变 |
| 端点 | 每 run 一个端点 | 端点共用，每 run 一份 token |
| 兼容期 | — | 同时注册 `scry_history` 别名指向同一组，两个 run 周期后删除 |

理由：工具名已固化在提示词与 smoke（`smoke-history-reader.ts:56`），改名纯增风险；服务名合并才能做到「每 run 注入一次」。

### 1.3 组与工具的关系

底座本身不含工具。组是 `tools/list` 的过滤单位，也是上限单位（`session.send` 受跳数与频率限制，`history.read` 不受）。**底座不判权限**：权限在 P4，而 P4 今天拒一切 agent actor（§0.4），这一步是 §9 的前置改造，不能当作已存在的能力。

## 2. 工具面

### 2.1 共同规则

- 五个工具都在 `session` 组；`send` 与 `interrupt` 另需写权限。
- 返回字段按工具职责分：读类给 `seq`（`orch_event.seq`，单调），写类给 `runId` + `delivery` + 最新 `seq`，list 给每行 `revSeq`。`wait` 的 `sinceSeq` 只接受读类或写类返回的那个 `seq`。
- 错误用固定 `code` + 人话 `message`：`session_not_found`、`target_not_allowed`、`permission_wider_than_caller`、`cross_provider_permission_unsupported`、`rate_limited`、`hop_limit_exceeded`、`queue_full`、`duplicate_client_request_id`、`orchestration_unavailable`、`invalid_request`。
- 读工具标 `readOnlyHint`，写工具标 `destructiveHint`，与 `historyReaderTool` 一致。

### 2.2 逐工具

| 工具 | 入参 | 返回 | 主要错误 |
|---|---|---|---|
| `scry_session_list` | `scope?`（workspace/all）、`provider?`、`status?[]`、`titleContains?`、`cursor?`、`limit?`（≤100，默认 20） | `sessions[]`：`sessionKey`、`title`、`provider`、`profile`、`cwd`、`activeRunId`、`lastRunOutcome`、`pendingQuestions`、`revSeq`；`nextCursor`、`total` | `invalid_request` |
| `scry_session_read` | `sessionKey`、`view?: 'turns'\|'activity'`（默认 turns）、`afterSeq?`、`beforeSeq?`、`limit?`（≤50，默认 20）、`maxCharsPerItem?`（≤8000，默认 2000）、`itemId?` + `textOffset?` | `session` 摘要、`items[]`（`seq`、`ordinal`、`author`、`origin`、`delivery`、`outcome`、`text`、`textTruncated`、`nextTextOffset`）、`nextSeq`、`hasMore` | `session_not_found` |
| `scry_session_send` | `sessionKey`、`message`、`mode?: 'auto'\|'immediate'\|'queue'\|'steer'\|'restart'`（默认 auto）、`clientRequestId`（必填） | `runId`、`messageId`、`delivery: 'started'\|'queued'\|'steered'\|'restarted'`、`queuePosition?`、`hop`、`permissionBasis`、`seq` | §2.1 全集 |
| `scry_session_wait` | `sessionKey`、`runId?`、`sinceSeq?`、`timeoutMs?`（默认 20000、上限 25000）、`until?: 'turn_settled'\|'session_idle'` | `runId`、`state`、`lifecycle`、`seq`、`timedOut`、`next: 'call_again'\|'end_turn'` | `session_not_found` |
| `scry_session_interrupt` | `sessionKey`、`runId?`、`reason?`（≤500）、`scope?: 'run'\|'session'` | `runId`、`status: 'interrupt_requested'\|'no_active_run'\| 终态枚举`、`seq`、`cancelledRunIds?`（`scope:'session'`） | `session_not_found` |

`mode: auto` 的语义与 t3 一致（空闲开一轮、运行中插话或排队），但 `dispatchMessage` 只有四个模式，**auto 需要新增一层解析**（目标空闲 → `immediate`；有活动 run 且 Provider 支持原生插话 → `steer`；否则 `queue`），解析层不放进工具。
`scope: 'session'` 要清空该会话里由 agent 发起、尚在排队的消息并停子任务；`session.stop_subtasks` 今天只收 peer actor，需要一并放开（§9 前置 P2）。

### 2.3 与 t3 逐项对照

| 项 | t3（ca5da011） | Scry 设计 | 判断 |
|---|---|---|---|
| 目标标识 | `threadId` + `environmentId` | `sessionKey`（`orch_p_session.session_key`） | 不同：Scry 无环境链，单机 |
| 列表过滤/返回 | 项目、状态、settled、snoozed、子 agent；含 link、PR、模式、模型 | 工作区、Provider、状态、标题；含 provider/cwd/activeRunId/pendingQuestions | 不同：不引入新状态，也不把模型名写进证据 |
| 读视图 | `messages`/`activity`，位置游标 | `turns`/`activity`，`seq` 游标 | 不同：`orch_event.seq` 是权威顺序，位置游标要多存一份投影 |
| 长文本 | `itemId` + `textOffset` 续读 | 同 | 一致（历史检索已用同一手法） |
| 发送模式 | `auto`/`queue`/`steer`/`restart`，`auto` 是服务内部解析 | 四模式同名 + 新增 `auto` 解析层 | 一致：解析层要对齐 `dispatchMessage`，不能写进工具 |
| 发送附加 | `freshContext`、`outputSchema` | 不做 | 不同：首片只求「发得进、等得到、打不断」 |
| 幂等 | `clientRequestId` 可选 | 必填 | 不同：agent 重试比人频繁 |
| 等待 | 默认 30s 上限 45s，可等委派与输出 | 默认 20s 上限 25s，边沿触发 | 不同：新服务自设 30s 工具预算，留 5s 余量 |
| 打断 | `runId?` + `stop` | `scope: 'run'\|'session'` | 语义一致，命名不同 |
| 权限上限 | 目标不得比发起方宽 | 同；跨 Provider 只允许目标 `default` | 不同：档位跨 Provider 语义不同（security §S1.1） |
| 授权 | 网关按线程签 token | per-run token + 会话对授权 | 不同：Scry 的 run 更短命，见 §4 |
| 唤醒 | 委派完成唤醒父线程 | 不自动唤醒 | 见 §6 |

## 3. 每个 Provider 的注入通道

规则按草案原文：凭据不进 argv、不进环境变量。

| Provider | 可行通道 | 凭据落点 | 结论 |
|---|---|---|---|
| Codex | `thread/start` 的 `config`：`mcp_servers.<name> = { url, http_headers, tool_timeout_sec, enabled_tools, omit_tools_from }` | app-server 内存 | **可用（实测）** |
| Qoder | SDK `createSdkMcpServer`，`type:'sdk'`，绑该 query | 进程内存 | **可用（静态），有阻塞**：本机 `qodercli 1.1.93` 与 SDK 1.0.17 不兼容（`sdk_worker_removed`，exit 42，W20-5 §4、W6 §4），须用 SDK 内置 CLI |
| Antigravity | ACP `session/new` 的 `mcpServers`（`antigravity-history-mcp.ts:140-158`） | ACP 报文，agy 会落库，故一次性 token | **已上线**，本次未端到端复验 |
| Pi | 只有 `mcp.json`；历史检索走环境变量（`pi-run.ts:63-65`），adapter `mcp:'none'`（`pi.ts:89`） | 文件或 env | **不可用** |
| OpenCode | `OPENCODE_CONFIG` 指向 0600 文件（`opencode-server.ts:354`） | 磁盘 | **不可用（严格）／可用（若接受 0600）** |
| Claude | 本阶段不做 | — | 不做 |

**与 main 的冲突（必须如实报告）**：main 已在用草案禁用的通道——Codex 把 `mcp_servers` 写进 argv，header 值进环境变量 `SCRY_MCP_HEADER_*`（`codex-mcp-config.ts:71`、`codex-client-pool.ts:233-273`）；历史检索用 `bearer_token_env_var`（`:91`）；Claude/Qoder 非 SDK 配置与 OpenCode 走 0600 文件（`private-mcp-config.ts:24-35`）；Antigravity 走一次性报文（`antigravity-history-mcp.ts:31-40`）。D1 要定「文件与一次性报文算不算允许」。

## 4. 权限

### 4.1 目标不得比发起方宽

`MODE_RANK` 已存在于 `src/main/providers/antigravity-permissions.ts:57`，序为 `default < auto_accept_edits < auto_review < full_access`，现在只在 Antigravity 内部用。设计要把它提升为共享纯函数并复用，**不新建第二张序表**。跨 Provider 不比较序，只允许目标 `default`，否则 `cross_provider_permission_unsupported`。理由：同名档位在不同 Provider 上效果不同（security §S1.1）。

### 4.2 允许发送的范围

**推荐：同一工作区（canonical cwd 相同）内任意 Provider 的会话。**
理由：工作区授权是已有的门，不需要新授权 UI；同工作区才共享代码改动。拒绝 `target_workspace_mismatch`。

### 4.3 确认方式

**推荐：按 (发起会话, 目标会话) 授权一次，默认拒绝，首次发消息弹一次卡片。**
三选：仅本次 / 本会话允许 / 拒绝。授权存 daemon，可在 B 界面撤销，A 归档时失效。
理由：一次委派通常 3~5 次往返，逐次确认等于把自动编排降级成人工中转。
风险：授权后 agent 在上限内可自动往返，并把 B 的输出带进 A 的上下文（提示注入扩散，security §S8）。缓解：默认关、粒度到会话对、上限（§5）、B 里显式来源（§7）、一键停。

### 4.4 发起方记录

`turn.author = 'agent'`、`origin = 'agent'`（`types.ts:13,15`），`ownerActor` 记发起方 run，界面、trace、导出都不得显示成用户。`evaluatePreDispatchRecheck` 的 agent 分支（`orchestrator-commands.ts:349-390`）在生产调用点不传那些输入，且 `decide()` 更早就拒了 agent actor——分支存在不等于已接线。

## 5. 防循环与上限

| 项 | 值 | 超限处理 |
|---|---|---|
| 跳数（`hop`） | ≤3（用户发起的消息 hop=0） | 拒绝 `hop_limit_exceeded`，提示「把结论带回，不要再转发」 |
| 每 (发起→目标) 对 | 6 条 / 60s（令牌桶） | 拒绝 `rate_limited` + `retryAfterMs` |
| 每发起 run | 20 条 | 拒绝 `rate_limited` |
| 每目标会话排队中 agent 消息 | 3 条 | 拒绝 `queue_full`，不丢、不静默合并 |
| 每工作区 | 60 条 / 10min | 拒绝 `rate_limited` |

一律「拒绝并给出可读原因」，无静默丢弃。agent 消息在 D1 队列里与用户消息同等可见、可拖动、可删。

## 6. 等待与唤醒

`scry_session_wait` 边沿触发：订阅 `orch_event` 的 seq（`schema.ts:11` AUTOINCREMENT），触发条件为 `run.lifecycle`、`session.active_run_id`、`pending_questions` 任一变化；`sinceSeq` 后的第一个边沿返回，不轮询、不定时扫表。超时返回 `timedOut: true` + `next: 'call_again'`。

**B 回复后是否唤醒 A：重新评估后仍推荐「不自动唤醒」。**
理由：A 的等待在同一轮内，边沿到了自己就返回。真需要唤醒的是 A 已结束这一轮之后，那等于让 B 替用户让 A 再花一轮：多一次付费、多一次权限行使，归因也难。`backgroundWake` 只覆盖 Provider 自己的后台工作（`session-capabilities.ts:100`），无跨会话先例。
替代：若维护者要「B 完成后让 A 继续」，做成显式会话对开关（默认关），排后续切片。

## 7. 审计与界面

- **B 里**：该 turn 带来源徽标「来自 <A 标题> 的 agent」，点开跳 A 的对应出站卡片；trace 上 `origin: 'agent'`。
- **A 里**：出站卡片显示目标、模式、`delivery`、`runId`、`hop`，被拒时显示 `code`；等待中的卡片显示已等多久。
- **一键停**：会话头部「跨会话消息」开关（关 = 撤销全部 agent 凭据 + 清排队 + 拒后续），并有「停止全部」；后者要先放开 `session.stop_subtasks` 的 actor 限制（§9 P2）。

## 8. 工具组清单（对照 t3 `apps/server/src/mcp/toolkits/`）

t3 共 17 组，每组都注册 `Tool.make` 并经 `McpHttpServer` 对外服务。

| t3 组 | Scry 对应能力 | 建议 | 理由 |
|---|---|---|---|
| orchestrator | §2 的 5 个工具 + `scry_capabilities` | **做** | 本切片目标 |
| message（`send_to_user`） | 轮次中给用户发 Markdown | 以后 | 需要新呈现面 |
| thread | 队列、问题、搜索已有投影 | 部分做 | 首版只做已覆盖部分 |
| toolSearch | 工具少 | 以后 | 等 code mode 定案 |
| attachment | App 已有附件通道 | 不做 | agent 侧无明确需求 |
| device | 设备端点在 P8 | 以后 | 依赖设备配对 |
| environment | 无环境链 | 以后 | 单机无需 |
| feedback | 无反馈通道 | 以后 | 需要后端，另立项 |
| html | 无内置预览宿主 | 以后 | 随 preview 一起 |
| issues | 不绑 issue | 不做 | Scry 不承担 issue 跟踪 |
| project | 多仓库项目未决 | 以后 | 等维护者决定 |
| preview / previewControls | 无内置浏览器宿主 | 以后 | 属 P10 之后 |
| pullRequests | 无 | 不做 | 维护者既有决定 |
| theme | 无 | 不做 | 界面偏好不该给 agent |
| workflow | 无 | 不做 | 无对应产品面 |
| worktree | 属 P4/P5 | 以后 | 随 handoff 一起设计 |
| 定时任务（orchestrator 内） | 无 | 不做 | 维护者既有决定 |

## 9. 分步实现顺序

| 步 | 内容 | 可独立合并的理由 | 估算 |
|---|---|---|---|
| P1（前置） | 放开 agent actor：`decide()` 加受控 agent 通道（`:69`），校验凭据、caller 存活、权限上限 | 纯策略改动，有既有测试对照 | 2–3 人日 |
| P2（前置） | `session.stop_subtasks` 接受 agent/local actor（`:239`），限停自己那条链 | 单点授权 | 0.5–1 人日 |
| S1 | 底座：daemon 服务、per-run token、组过滤、`scry_capabilities`、历史检索迁为第一组（保留别名）、自设超时 | 只搬历史检索，行为不变 | 2–3 人日 |
| S2 | `scry_session_list` + `read` | 只读，无写风险 | 1.5–2 人日 |
| S3 | `scry_session_send`：`auto` 解析层、权限比较（复用 `MODE_RANK`）、会话对授权、`actor: agent` 审计 | 写入单独一步，含授权 UI | 2.5–3.5 人日 |
| S4 | `scry_session_wait`（边沿）+ `interrupt`（含 session 级） | 只依赖 S3 | 1.5–2 人日 |
| S5 | 上限、一键停、A/B 界面 | 可独立验收 | 1–1.5 人日 |

合计 11.5–16 人日，含两个前置。估算按复用现有队列/停止/投影计，不含 Provider 新通道。

## 10. 测试计划

| 层 | 测什么 | 入口 |
|---|---|---|
| 契约/单测 | schema ↔ `dispatchMessage`、`auto` 解析表、权限纯函数、跳数与令牌桶、hop 信封、等待边沿（假时钟） | 直接调模块 |
| 真实入口 | preload → main → daemon 底座（真 loopback/token）：授权卡、拒绝码、组过滤、run 终态与停止撤销 | 临时 `userData` + 工作区 |
| 真实 Provider | Codex（注入后 `scry_session_list` 可调用）、Qoder（进程内工具可见，用 SDK 内置 CLI）、Antigravity（ACP 后被调用） | 临时 `HOME`，L3 每批一次 |
| 不做真机 | Pi、OpenCode：fixture 断言 unavailable 与原因文案 | 无 |

## 11. Provider 实测结果

| Provider | 版本 | 验证方式 | 结果 | 证据 |
|---|---|---|---|---|
| Codex | codex-cli 0.170.0 | `app-server --strict-config` + `thread/start` 带 `config` | **成立**：`connected`、`authStatus: bearerToken`、`scry_session_list` 被发现；token 不在 argv/env | `W31/codex-thread-mcp-v2/report.json` |
| Codex · resume | 同上 | 再带 `config` resume | **证据指向「不替换」**：新探针 0 请求，状态仍指旧端口；t3 同向断言「in-place resume 保留 config」（`CodexAdapterV2.ts:2572`）。未跑完整 resume | 同上 |
| Qoder | SDK 1.0.17 | 读 SDK 产物 | **成立（静态）**：`type:'sdk'` 只进进程内 map，不进 argv | `W31/qoder-sdk-1.0.17.txt` |
| Antigravity | agy 1.5.27 | `agy acp` 握手 | **仅到能力**：`mcpCapabilities.http: true`；`session/new` 返回 `Authentication required`，本次未记录请求报文 | `W31/antigravity-acp.json` |
| Pi | rotom | 查非文件/非 env 通道 | **不可用**：只有 `mcp.json` 与环境变量 | `W31/pi-mcp.txt` |
| OpenCode | — | 读 main 实现 | **不可用（严格规则）**：`OPENCODE_CONFIG` 指向 0600 文件 | `opencode-server.ts:354` |

证据根：`~/.local/state/scry-handoff-evidence/W31/`；脚本在 `experiments/`。

## 12. 需要维护者决定

| # | 问题 | 选项 | 推荐 |
|---|---|---|---|
| D1 | 草案只禁 argv/env，没提文件与一次性报文；而 main 已用 Codex argv+env、0600 文件、Antigravity 一次性 ACP 报文 | A. 扩展为「凭据只存在于 per-run 生命周期，0600 或临时 env 均可，run 结束撤销」；B. 冻结现状并逐个改通道，未改完标 unavailable | **A**：B 会让 Codex 历史检索与仓库 MCP 一并失效 |
| D2 | 确认方式 | A. 每次确认；B. 会话对授权一次（默认拒绝，可撤销） | **B**：逐次确认把 3–5 跳的委派退化成人工中转 |
| D3 | 允许范围 | A. 同工作区任意 Provider；B. 同工作区且同 Provider；C. 任意会话 | **A**（跨 Provider 仅目标 `default`） |
| D4 | B 回复后是否唤醒 A | A. 不唤醒；B. 会话对开关打开后唤醒 | **A**，B 留以后 |
| D5 | 上限数值 | A. hop 3 / 6 条每分每对 / 20 条每 run / 排队 3 / 60 条每 10 分；B. 更宽；C. 更严 | **A**：先最保守，凭真机数据再调 |
| D6 | 不可用 Provider | A. 只做 Codex+Qoder（Qoder 用 SDK 内置 CLI），其余标 unavailable；B. 允许 per-run 0600 文件打开 Pi/OpenCode；C. 等 Antigravity 复验 | **A**：B 会重引入 D1 争议 |
| D7 | 第一批工具组 | A. `history.read` + `session.*` + `scry_capabilities`；B. 再加 `thread` 的队列/问题；C. 一次 5 组以上 | **A**：底座加一条真用起来的线 |
| D8 | 是否授权改 P4 的 actor 策略 | A. 批准 P1/P2；B. 先只做读工具，写能力等下一期 | **A**：没有 P1/P2，send/interrupt/stop-all 都不成立 |

## 13. 未解决与限制

- Codex `thread/resume` 不替换旧 config 是间接证据（0 请求 + 旧端口 + t3 注释），未跑完整 resume；若成立，轮换只能靠「一 run 一 native 线程」。
- Antigravity 未端到端复验，本次也未记录 `session/new` 请求报文；字段形状引自已上线的 `antigravity-history-mcp.ts`。
- Qoder 依赖 SDK 内置 CLI；本机 1.1.93 不可用只在既有报告里，本期未复跑。
- 上限数值无真机数据；工期为估算。
- 跨工作区、跨设备、托管策略、定时任务不在本切片。
