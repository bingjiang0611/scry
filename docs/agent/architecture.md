# scry · architecture

按任务读取相关小节，不要求每次全文读取。代码块与行内路径均相对仓库根；命令执行前核对实际文件和 package scripts。当前根指南见 [AGENTS.md](../../.agents/AGENTS.md)。

## 术语

Scry 是一个 local-first 的 AI coding agent 观测与治理桌面 App。它在应用内驱动本机 Provider CLI/SDK，把会话、工具调用、文件足迹、用量、诊断和干预呈现为可检查证据。

领域定义统一见根目录 [GLOSSARY.md](../../GLOSSARY.md)。以下保留实现层词汇，不以代码中历史沿用的 `session` 名称推断领域身份。

- **Provider**：所接入的 Agent 执行系统，不等于模型或 Provider adapter。
- **runtime provider**：实际 transport：`claude_sdk`、`codex_cli`、`qoder_cli`、`opencode_server`、`pi_rpc`、`antigravity_acp`。
- **Provider adapter**：实现 run，并可选实现 fork、Skill、MCP、command、trust、run-control 等 facet 的边界对象。
- **CapabilityEnvelope**：显式表达 ready、degraded、unavailable 的能力结果。
- **Conversation / binding / native session**：Scry 会话、执行目标关联、Provider 原生会话分别建模；见 `src/shared/conversation.ts`。App 归档引用也不由原生会话身份推导。
- **run / turn / record**：活动执行、Agent 工作轮次、持久证据记录不可混用；见 `src/main/run-registry.ts` 与 `src/shared/turn-record-contracts.ts`。轮次角色须由宿主结构化声明，不能把所有记录当作主 Agent 的人工回合。
- **trace event**：归一化后的模型、工具、Hook、usage、错误或 lifecycle 观测事件。
- **logical call**：聚合 lifecycle 事件后的单次工具/Skill/MCP/agent 调用。
- **turn record**：带 evidence status/quality/provenance 的版本化轮次记录；后台唤醒可产生关联原轮次的续段记录，记录数不是人工回合数。
- **scry CLI**：已拆出至独立仓库并作为外部 npm 包分发的记录器（W24 S5 / #267），由用户自行安装并 `scry init`，写工作区 `.scry/`。对 App 它是外部工具：App 不读它的配置和数据，不为它设置环境变量，也不在 diff 里特殊对待 `.scry/`（W23-C）。
- **trace archive**：Scry App 为历史 UI 保存的轮次/事件档案，是 App 唯一的轮次存档。
- **SQLite ledger**：面向分析、用量、账单和聚合的本机数据库；可以降级，不是 Provider transcript。
- **permission mode**：default、auto-review（仅支持的 Provider）或 full access；不是统一 sandbox 等级。

### 边界场景核对

| 场景 | 领域结论 | 合同与实现入口 |
| --- | --- | --- |
| 切换 Provider 后仍在同一 Scry 对话中交流 | Scry 会话持续存在，不代表沿用同一个原生会话；可见历史不等于已投递上下文 | `src/shared/conversation.ts` |
| 从可见历史创建侧边会话，随后来源继续收到消息 | 新会话保留创建时点的消息副本，不是来源的实时镜像或原生分叉 | `src/shared/conversation.ts` |
| 主 Agent 停顿后被后台结果唤醒，或宿主发起审批轮次 | 续段记录与角色须分别解释，不能累加为人工回合 | `src/shared/turn-record-contracts.ts`、`src/shared/turn-record-validate.ts`、`src/shared/turn-record.test.ts` |
| 仅有部分请求的精确 Credits | 精确性不代表覆盖完整；可同时为 `exact` 与 `partial`，不能补零或混入美元 | `src/shared/credit-usage.ts` |
| 已选择 full access，但仓库配置发生变化 | 仍需执行信任与指纹重验；自动授权不等于手动批准 | `src/main/mcp-execution-trust.ts`、`src/main/codex-hook-trust.ts`、`src/main/opencode-plugin-trust.ts` |
| Provider 已结束，但本地归档仍在收尾 | Provider 结束不等于 Scry 本地收尾完成 | `src/main/run-registry.ts` |

这些是文档与代码合同核对，不代表当前版本的端到端运行验收。

## 架构与数据流

```text
React renderer
  -> typed window.scry preload API
  -> trusted IPC handler（Electron main）
  -> daemon 本地通道（scry-host；只有 daemon 组装并运行 Provider 流水线）
  -> orchestration：decide() 产出事件 / effect / 回执 -> 派发
  -> ProviderRegistry
  -> provider-specific adapter
  -> local CLI / SDK / server / JSONL RPC
  -> normalized TraceEvent / logical calls / canonical evidence
  -> live UI
  -> trace archive + SQLite ledger
```

持久面彼此独立：

- `app.getPath('userData')/scry.db`：SQLite analytics/usage/billing ledger，WAL + migrations；native module 失败时 App 降级运行。
- `conversations/`：受管对话（`Conversation`）元数据、binding、轮次索引与每会话 `artifacts/`；新建本地会话默认走受管对话（#328）。
- `app-sessions.json`：项目目录与历史旧式本地会话 catalog；新建会话不再写旧式记录，存量保留读回与按需 adopt；不扫描并收编所有终端会话。
- `trace-archive-*`、`transcripts/`：App-owned historical evidence/mirror。
- `db-turn-outbox/`：数据库暂时不可写时的 durable turn replay queue。
- `<workspace>/.scry/`：scry CLI 自己的数据，App 不读不写；在 App 看来就是工作区里的普通文件。
- Provider 原生 transcript/history：由各 Provider 拥有，删除 Scry 副本不等于删除 Provider 原件。

不要用一个 store 的成功去推断另一个 store 已提交；跨 store 操作需要明确顺序、partial failure 和 retry handle。

手机运行的历史恢复：
- `remote-run-binding` 每秒合并一次运行中 checkpoint，同一轮只允许一个写入在途；终态等待该写入，再写 terminal progress 与 archive。Provider promise 拒绝也保存已产生的内容。硬退出可能丢失最近一个刷新间隔及在途写入，不能承诺逐事件无损。
- `trace-turn-progress` 显式区分 running 与不可变 terminal。仅没有活动 owner 时，重启恢复才把 running 标为 interrupted，并注明内容可能不完整。
- 旧 Pi 手机会话缺少归档时，Mac 可只读恢复默认 `~/.pi/agent/sessions` 下经会话 ID/cwd 校验的 v3 原生记录；按 parent ancestry 读取当前分支。与后续 Scry 归档只按 Provider 原生 turn ID 关联，不按提示词去重。无法关联的归档轮次单独保留并提示可能重叠，不隐藏失败请求，原件不变。
- 原生恢复不启动 Provider，不补造用量、审批、文件变更、图片或终态，不写 `.scry`。当前只支持默认目录及不超过 64 MiB 的文件，恢复时先读完整当前分支并关联归档，再分页展示；自定义目录需先增加 profile 到根目录的明确绑定，大文件或读取耗时明显时需改为流式读取/原生 ID 索引。`--dev-pi-history-only` Electron fixture 覆盖实际点击、分页和续聊后重新打开。

## daemon、编排与内置 MCP

- **项目主对话**由 `ConversationStore.openProjectMain` 在同一宿主的 ownership 临界区按 canonical cwd 找回或创建，持久身份是带 `projectMain` 标记的随机会话 ID。桌面从 `conversation:projectChat` 进入，配对端从 `projectChat` 进入。首次明确打开可建空对话。带 `rootId` 的读取和恢复只能查找。会话列表从同一份目录元数据识别主会话。
- **任务与权限**由 `src/daemon/project-chat.ts` 校验项目、会话文件和当前投影，`project-chat-tasks.ts` 按主会话归属读取直接委派的状态。查看列表不会领取结果。协调说明只随允许使用会话工具的主对话人工输入交给 Provider。查看历史不会把这些说明写成用户输入。主对话后续轮次不会取得原运行专属的领取、回答或停止权。
- **项目续派**由 `project-routing.ts` 按待处理事项和公开标题与本轮请求的相关性排序。Agent 决定是否把当轮 `continueThread` 交回 `scry_session_delegate`。宿主在受理与派发时复核线程、原授权和原生绑定。通过后用 `run.submit` 发起新的受管任务，沿用原执行配置，独立记录父运行、任务回执和唤醒。项目列表按原始建档身份导航，按最近受管任务显示进度。普通追加消息不参与归并。
- **远端操作**通过 `projectHistory` 读取有界的可见历史，通过 `projectSubmit` 和已有的意图账本发起受管运行。主机在受理和派发时核对目标和设备权限。用户直接追问执行对话沿用该会话，不重开原委派。普通会话、自动唤醒和 Fleet 计划保留原有执行路径。

- **进程分工**：自 S3 起只有 daemon 运行 Provider；Electron main 经 daemon 本地通道控制，并保留 App 自己的投影（[ADR 035](../adr/035-host-runtime-composition.md)）。daemon 存活与登录服务分开（[ADR 039](../adr/039-daemon-service-lifecycle.md)）。
- **编排存储**：`src/host-runtime/orchestration/` 是 SQLite 事件日志加投影。`decide(cmd, view)` 只读视图、产出事件 / effect / 回执，不做 I/O；派发前重验 grant、canonical cwd、workspace authority 与 trust（[ADR 038](../adr/038-orchestration-decisions-and-delivery.md)）。证据原子提交、不确定写入加 fence（[ADR 036](../adr/036-orchestration-storage-durability.md)）。迁移是 `schema.ts` 里只追加的 `ORCH_DDL_V<n>`。
- **交接**：Scry 会话对应 t3 的 AppThread，binding 对应 ProviderThread。`orch_handoff_cursor` 自迁移 V26 起按会话绑定键 `(provider, profile, cwd, native_session_id)` 记录已同步位置：同一 Provider 下不同 Agent Profile 或目录互不覆盖，旧行无法证明归属时不据此跳过历史。换 Provider 时按该位置补交缺失轮次，预算见 `conversation-handoff-budget.ts`（16k token / 64 KB）；被省略的内容由冻结快照经 `scry_thread_read` 读取。可见历史不等于已投递上下文（[ADR 014](../adr/014-conversation-ownership-and-side-chat.md)）。
- **内置 MCP 底座**（`src/daemon/mcp/`）：daemon 只起一个端点 `scry_mcp`（兼容别名 `scry_history`）。凭据按 `{sessionKey, providerSessionKey}` 一份、跟 Provider 会话而不跟 run，只存哈希，空闲 30 分钟过期；Provider 会话释放、会话删除、daemon 退出即撤销。每次调用由 `agent-caller.ts` 重新解析到该会话当前的活动 run，不信任调用参数。端点起不来时 run 照常执行，只是没有工具。
- **注入通道**（`src/main/providers/orchestration-injection.ts`）：档位是 Provider 的属性，argv 永远不用。Codex、Antigravity 走内存，Qoder、OpenCode 走 0600 私有文件，Pi 走环境变量；Claude 不接入（维护者 2026-12-10 决定）。
- **工具组**（`tool-group.ts`、`groups/`）：组是唯一扩展单位，现含 `history.ts`、`capabilities.ts`、`session.ts` 与仅对受管会话注入的 `artifacts.ts`（`scry_artifact_publish`）。新组是 `groups/` 下一个模块，在 `injection-service.ts` 里登记进 daemon 端点自己的注册表（`registerToolGroup` 写的默认注册表端点不读）；会话默认拿到哪些组也在那里定，每多一个默认组，每轮都会多带工具清单。组看不到凭据、不直接写库（写操作提交编排命令，经 `decide()` 授权），处理逻辑不按 Provider 分支（可用性在 `providers` 里声明），各自声明调用上限与超时；工具名必须以 `scry_` 开头。
- **受管对话与 Provider 运行态**：新建本地会话首轮经 `conversations.create` + `conversation:send` 统一进受管对话（空草稿按 `discardEmpty` 清理，#328），侧栏行直接提供置顶/存档/右键重命名（#330），支持宿主队列与原生 steer（#338）及 Artifacts 预览/持久化（`artifact-store.ts`）。进程与后台策略按 Provider 显式维护：OpenCode 共享模型缓存与插件安装目录、空闲 15 s 回收且上限 3（#318）；Codex 活跃轮次保活池化 `app-server`（#337）；Pi 前台结束后保活后台任务并归档原生续段（#333）。上游 CLI 兼容性规则只声明已知版本事实，不对更新版本误标未验证（#334）；Rotom 校验 `@bingjiang0611/rotom` 包结构、`>= 0.1.25` 与实时脚本哈希进 `continuationKey`，不在源码写死启动器哈希白名单（#329）。
- **会话间消息**：agent 是 `decide()` 的一类 actor（`agent-policy.ts`）。同一工作区内首次发送时，宿主校验会话、权限档位、停用和撤销状态后，为有序会话对签发 grant（`actor=system`、`source=auto`），不弹窗、不代用户批准旧请求。agent 不能自行签发，目标权限不得比发起方宽。hop 与频次上限在 `src/shared/session-messaging-limits.ts`，计数持久化，重启后仍然有效。拒绝也留回执，审计记 `origin='agent'`。steer 不产生 run，派发前同样校验。桌面 Agents 看板按实际发送和父子运行展示协作，停止协作只作用于该树的 agent 子任务，不停止收到插话的用户运行。
- **Fleet 运行时**：`src/daemon/fleet-runtime.ts` 负责计划的调度/同步/会话执行，`fleet-host-adapter.ts` 把它接到真实 daemon 的 orchestration、run 控制、指标、工作区授权与推送；`host-process.ts` 在 authority 建立后打开 `FleetTransport` 并启动运行时（remote 关闭时只允许单机调度，不发起网络）。认证路由按用途拆成三个 op：`fleet`（iPhone 管理）、`fleetPush`（推送绑定）、`fleetPeer`（机间转发）。机器配对 CLI 与操作见 [fleet-peer-pairing.md](fleet-peer-pairing.md)。
- **手机推送（APNs）**：daemon 可直接通过标准 APNs HTTP/2 发送固定摘要，不经云端调度服务；未配置时明确禁用。APNs HTTP 200 只记为 accepted，不代表设备收到。配置、路由注册与 opt-in 签名见 [fleet-push.md](fleet-push.md)。
- 设计全文与 Provider 实测：[P6 会话间消息](../plans/remote-runtime-v2/P6-session-messaging.md)、[配套计划](../plans/remote-runtime-v2/P6-session-messaging-plan.md)。

## 架构演进提案

- [无界面执行与证据引擎技术方案](../research/headless-execution-engine-design.md)：评审后收敛为 P0 归因＋P1 增量 trace 的首个切片；独立宿主、journal 与完整引擎作为条件性附录。**尚未实现，不默认执行后续阶段，不替代当前架构或现有权限/证据合同。**

## 代码地图

- `src/main/index.ts`：Electron composition root、IPC 与生命周期热点；优先提取 focused module，不继续堆叠无关 policy。
- `src/main/providers/types.ts`、`registry.ts`：Provider adapter/facet/capability 主接缝。
- `src/main/providers/{claude,codex,qoder,opencode,pi,antigravity}.ts`：transport-specific adapter。
- `src/shared/{provider,runtime,trace,turn-record,workspace,terminal}.ts`：跨进程与持久合同。
- `src/main/{agent-runner,run-registry,run-outcome}.ts`：执行、活动 run 与结局。
- `src/daemon/`：daemon 入口、本地通道、host-process 装配与编排接线；`src/daemon/mcp/`：内置 MCP 端点、会话凭据、注入与工具组。
- `src/host-runtime/orchestration/`：编排的 decide、事件日志、投影、迁移、恢复与会话消息授权。
- `src/main/conversation-*.ts`、`src/main/{artifact-store,artifact-preview,open-artifacts-runtime}.ts`：受管会话的发送、宿主队列/原生 steer、交接预算、历史来源、侧边会话与 Artifacts 持久化/预览。投递状态的判定只在 `conversation-delivery-verdict.ts` 一处：正常发送、daemon 终态回写与启动恢复共用，缺归档的已接受轮次在交接说明中标注内容缺失（[ADR 014](../adr/014-conversation-ownership-and-side-chat.md)）。交接按已接受的 steer 切开助手文字；每条 steer 作为独立用户条目参与增量覆盖，省略的正文可用 `scry_thread_read` 分页读回。
- `src/main/{renderer-security,workspace-authorization}.ts`：renderer 与 workspace 文件信任边界。
- `src/main/{mcp-execution-trust,codex-hook-trust,opencode-plugin-trust}.ts`：仓库控制执行的指纹授权。
- `src/main/{db,db-migrations,db-outbox,span-ledger,billing-ledger}.ts`：SQLite、分析与账单。
- `src/main/{transcript-archive,trace-turn-progress,session-history}.ts`：证据归档、恢复和合并。
- `src/shared/turn-capture/`：App 自己的回合采集代码（聚合、git diff、正文存档、工具正文）。最初从记录器复制而来，W23-C 起独立演进，出处见 [出处清单](../plans/remote-runtime-v2/recorder-split-provenance.md)。独立记录器 CLI 已在 W24 S5（#267）迁出本仓。
- `src/preload/index.ts`：Renderer 唯一 privileged API。
- `src/renderer/components/`、`hooks/`：聊天、会话、分析、诊断、MCP trust、workspace、terminal 等 UI。
- `scripts/`：package allowlist、Electron security smoke、release policy、atomic installer 与规则守卫。
- `src/shared/turn-record.ts`、`src/shared/turn-record-contracts.ts`、`src/shared/turn-record-validate.ts`：App 侧 turn record 与 evidence 语义权威实现。

