# Rotom 独立 Provider 与 Orchestration V2 两级编排（方案 C）

2026-12-24 · **方案 C 候选集成**。最初基线为 Scry `79f5c352b`，Rotom 0.6.0，协议样本 `7f81c103`。本次联调覆盖 Rotom `584de0b1` 的协议样本。t3code 保持项目指定的 `ca5da011` 对齐基准，另查 `dcf68471` 的演进。文末逐项给出源码位置。权限、模型调用和运行行为以实际部署版本为准。

验收分层记录。Scry 的隔离 Electron 测试使用受控 Provider 复核会话身份、工具回执与重启恢复。Rotom CLI 的离线验证使用本地测试模型，区分原生结果投递与 Scry 宿主唤醒。模拟器、受控进程与双仓协议样本无法证明线上模型、实体设备配对或发布包的运行结果。各次验证覆盖的提交和未测路径见对应 PR。

## 1. 交付界线

**一次委派创建一个独立受管会话。** 用户说“起 N 个 Rotom”时，主 Agent 发出 N 个可分别重试的委派；每个会话可以再用 Rotom 原生 Worker。只有前者是 Scry 会话。能选择 Rotom、给已有会话发消息只是基础，不算 C 交付。

| 意图 | 执行者与入口 | 边界 |
|---|---|---|
| 给已有会话追加工作 | Scry 现有 `scry_session_send` | 目标保留自己的目录和上下文；插话不取得目标运行控制权。 |
| 开独立执行会话 | Scry 新增 `scry_session_delegate`，每次一个 | 只传任务正文，不自动附带父会话历史或摘要；返回独立任务、会话和首次运行身份。 |
| 子会话自行分工 | Rotom 原生 subagent / workflow / job | Scry 观测并按能力控制，原生结果先回所属会话，不向祖父越级投递。 |
| 指挥与验收 | 父会话读结果、提问或追加工作 | 结束、送达和验收分开。主会话断线后先找回原任务，不重发整段指令。 |

范围以 **Scry 发起的运行及其可信关联** 为准。包含由这些运行派生的原生子任务和已有的 Scry 历史绑定。不扫描、导入、展示或接管终端等外部启动的 Rotom；不从目录相同、进程名、日志路径或时间相近推断归属。独立接入后也不能经旧 Pi 的扫描路径将外部 Rotom 自动纳入。历史绑定只证明关联，不证明进程仍在运行。

## 2. 产品决定和执行边界

**决策记录与覆盖关系（本轮维护者明确，2026-12-25）。** 方案 C 只适用于 Scry 发起的受管运行及其可信关联（含 Scry 发起的 Rotom 与受管委派）；不接管外部 Rotom，不改原生 Pi 语义。维护者在本轮明确：受管委派默认允许，不新增项目开关、协作组预授权或逐次确认；跨 Provider 允许有效权限兼容的组合，不因 Provider 不同拒绝；绝不隐式提权、新增权限或放宽工作区/指纹/撤销/消息防环/容量边界；权限只取自显式宿主配置。[P6 决策](P6-multi-agent-decisions.md) 的 D2/D6 与 [安全模型](P6-multi-agent-security.md) 的 S1.2/S1.3/S1.4/S2/S6 是 2026-11-19 第一切片草案规则，保留为历史记录，不冒充它们改签；方案 C 以本记录覆盖其项目/会话开关、逐次确认与跨 Provider 限制。AGENTS.md 总则（`full_access` 是用户明确选择、自动来源不是用户批准、权限策略变更需维护者同意）仍成立，此处是本轮维护者的专项决定。

| 主题 | 目标行为 |
|---|---|
| 身份 | Rotom 和 Pi 平级；继续维护 Pi。共享 RPC 通信，不共享产品身份、会话池键或未经协商的能力。 |
| 创建 | C 中可用编排工具的受管 Agent 默认可以创建受管执行会话。无项目开关、协作组预授权或逐次弹窗；宿主自动记录来源，不伪造用户确认。 |
| 跨 Provider | 对已接入编排的 Provider 一视同仁。取消“只因跨 Provider，目标就只能是 default”的特判；允许跨 Provider 的全权限到全权限委派，不新增配对审批。不是给所有运行自动开全权限。 |
| 数量 | 不给 Rotom 设置固定并发、批次大小或新深度上限。沿用宿主容量、会话消息防环、频率和队列保护；详见第 7 节的决策边界。容量不足按项报告，不能伪造已启动。 |
| 分工 | 明确要求独立会话时走受管委派；短时内部分析可用原生 Worker；复杂任务可以两层混用。不得在任一路失败时偷偷换成另一路。 |
| 展示 | 普通侧栏按协作组折叠，Agents 看板显示执行树，轮次内保留摘要；受管会话可单独打开，原生节点按真实能力操作。 |
| 双仓 | Scry 先兼容现有协议；Rotom 补结构化能力。协议样本两仓联测，分别交付，不要求锁步升级。 |

### 工作目录：沿用会话启动目录，不自动创建 Worktree

- 发给**已有**会话时使用目标自己的 canonical cwd，不改成发起者的目录。**新建**委派默认继承发起会话的 cwd；明确指定已有受管工作树才使用其目录。按宿主的项目归属和工作区授权校验，不接受模型随意指定的宿主路径。重连时目录失效就报告失败，不回退到 home 或仓库根。
- cwd 决定命令从哪里开始，不隔离写入。两个会话在同一目录对同一文件的写入会互相影响，也共享 Git 暂存区。默认不建分支、不建 Worktree、不自动合并。并行写同一路径时建议分工、串行或显式选用独立工作树；这不是启动门槛。
- 共享目录的 Git diff 是工作区证据，不自动算成某个 Worker 的产物；工具读写足迹与实际 diff 分开显示。独立工作树也不隔离端口、数据库或外部服务。

### 模型：不用猜测，区分主会话与原生 Worker

Scry 的 Pi 主路径在 [pi-run-success.ts](../../../src/main/providers/pi-run-success.ts) 读取本轮状态，按上游和模型 ID 设置模型，再设置思考强度。未发现这段逻辑会因网络错误主动切换模型。Rotom 0.6.0 的子 Agent 则可由独立配置指定模型；`runs/background/async-execution.ts` 从 `fallbackModels` 构造候选，`subagent-runner.ts` 按候选尝试。**支持回退不等于默认启用，更不能据此认定某次运行换过模型。**

- 受管会话按显式选择执行。指定的模型不可用时报告失败，Scry 不自行换模；网络重连不是换模指令。用户手动切换只影响该会话后续请求，不重写历史或改掉已派发的任务。
- 委派记录请求的上游、模型 ID 和思考强度；实际值取对应尝试的运行时证据。候选列表不证明实际使用过哪些模型。没有证据就只标“指定模型”，不把主会话模型复制给 Worker。已证实回退时展示尝试顺序。

## 3. 宿主接线和权限变更

在 [V2 持久化核心](P4-orchestration-core.md) 和 [会话间消息](P6-session-messaging.md) 上增量修改，不另起调度器。先改身份与策略，再接用户入口。下表是待实施变更，不是对现有功能的声明。

| 边界 | 主要入口 | 变更与不变量 |
|---|---|---|
| 发现和选择 | `claude-locate.ts`、`pi-agent-profiles.ts`、`shared/runtime-provider.ts`、Provider registry | 以已验证的 launcher、包与实际运行资源识别产品；独立 `rotom`，默认 Profile `rotom:default`；保留自定义 Profile 的独立性，不按显示名或路径粗暴合并。 |
| 运行与释放 | `pi-run.ts`、`pi-rpc.ts`、`create-run-pipeline.ts` | 复用进程通信、请求关联和清理；按 Provider 注册原生续段、后台保活与释放。保留 continuationKey、运行代次与已验证指纹。前台结束不等于后台结束。 |
| daemon 与远程 | `local-endpoint.ts`、`local-ops/queries.ts`、`host-runtime.ts`、`remote-provider-snapshot.ts` | 将硬编码查 Pi 改为从受管绑定取得 Provider，按能力分发。校验会话、目录、尝试和运行代次。旧客户端不认识 Rotom 时明确不可用，不冒充 Pi 执行。 |
| 历史与交接 | `orchestration-run-transcript.ts`、`transcript-interval.ts`、`handoff-cursor.ts` | 原生历史只按受管绑定定位。历史区间、交接游标、用量和任务归属一起迁移，防止重复补发或跳过上下文。 |
| 内置工具 | `orchestration-injection.ts`、`daemon/mcp/injection-service.ts` | 单独声明并验证 Rotom 的扩展注入通道；凭据绑定 Provider 会话，每次解析真实活动 run，释放、改键、删除、退出时撤销。凭据不进 argv、日志、投影或子任务。工具不可用时对话仍可用，不宣称支持编排。 |

### 跨 Provider 完全互通的含义

[Pi 入口](../../../src/main/providers/pi-run.ts) 仍要求显式全权限。[消息入口](../../../src/daemon/session-messaging.ts) 和 [编排决策](../../../src/host-runtime/orchestration/agent-policy.ts) 都按实际权限效果比较发起方与目标，插话也要通过这一检查。

**变更的是 Provider 差别待遇，不是运行权限的来源。** 对创建、发送、排队后派发、插话、重启采用同一判定：按 `src/shared/permission-policy.ts` 的逐 (Provider, 模式) 有效权限效果表比较编辑、命令、网络、OS 沙箱等边界，目标每一列都不能宽于发起方；同名 `auto_review` 等 Provider 私有审查器不互相换算。Provider 不同本身不是拒绝理由，兼容组合允许。不上调已配置的目标权限，新建会话从宿主已明确允许的执行配置解析模式，不凭模型参数授予全权限。效果表缺失、任一列更宽或不可比则拒绝并返回具体原因。例：同工作区、权限与能力均满足时，Codex 全权限 → Rotom 全权限允许；Claude 默认（编辑需确认）→ Codex 默认（工作区编辑免审批）按效果表拒绝，不能按 rank 当成同档；普通权限 → 仅支持全权限的 Rotom 拒绝，不能以编排兼容为由提权。

保留同工作区、调用身份、停用与撤销、自动 grant、仓库 trust/指纹、派发前重验、拒绝回执与审计。授权事实为系统自动，不是用户逐次批准。未接入内置工具的 Provider 不因协议兼容而自动获得工具。Scry 不是安全沙箱；并行创建可能产生模型费用和文件写入，不能替代发布、安装等操作原有的明确授权。

### 旧绑定迁移

1. 对已确认由 Scry 创建的 `(pi, pi:rotom, cwd, nativeSessionId)` 建立可追溯的旧键到新键映射。自定义 Profile 需有可验证来源；普通 Pi、来源不明或映射碰撞均不自动合并。
2. 新运行只写新身份。活跃旧进程保持原绑定到安全释放，不为迁移启动第二个写入者。恢复前重验当前指纹、cwd、原生身份；历史可读不代表允许接续。
3. 优先通过受管绑定解析旧键，复用现有交接游标，不批量改写历史事件。只有原有字段不足以保持唯一归属时才追加 schema 和事务迁移。旧凭据撤销并重新签发，不复制。回滚后旧端不认识的新身份只读或拒绝，不退回普通 Pi 发送。

## 4. 原生任务：先修正事实，再投影到协作树

以 [会话观察器](../../../src/main/providers/pi-session-observer.ts)、[任务归并](../../../src/main/providers/pi-task-state.ts)、[后台命令](../../../src/main/providers/pi-command-jobs.ts) 为起点。当前主线观察器的受控回放复现了占位标题覆盖、缺少回执 ID 时留下临时行、单任务补查污染其他任务。不是对截图原会话的事后归因。先将这三条做成回归，再拆 Provider。

### 身份和归并规则

- 原生节点按受管绑定、原生 runId、attemptId、必要的 childId 区分；另存发起它的 Scry run。工作流和步骤可以共享 runId，不能用 runId 单独去重节点。重试保留旧尝试，晚到旧事件不能改写新尝试。
- 贯通 Bridge 的 toolCallId。临时启动行只在可信关联唯一时升级；一对多时作为发起关系关联多项任务，不把多项任务合成一个。缺证据的通知留在未关联记录，不能按 worker 名、时间或日志路径猜测。
- 快照携带作用域（会话或指定任务）、运行实例、revision 和 complete。旧协议从发出的查询补作用域。仅在同实例、同范围内判断新旧；补查按查询目标去重。单项完整不代表全局完整，截断不证明缺席，缺席不证明结束。只用明确终态结束对应尝试。重连换代不能直接比较两代 revision。
- 标题优先用独立公开标题，其次安全角色名和稳定序号。脱敏占位不能覆盖已有有效名称，不从原始 prompt、文件路径或日志恢复秘密。通知仅引用能关联的任务，原始诊断放详情。
- 命令按运行实例和启动回执关联，不能跨进程只靠 job1。覆盖显式 job_start 和 bash 自动转后台。旧版没有可信启动或退出字段时显示观测不足；命令失败不推断 Worker 或父运行失败。

### 统一投影，不统一控制权

运行状态、观测可信度、结果投递、验收分别存储。任务运行中不显示成父会话的“等待结果”；暂时失联保留最后可信状态和时间，不算已结束。已结束不等于已送达，已送达不等于验收通过。对话、侧栏、看板和远端使用同一份活跃判定和任务身份，分开统计会话、顶层任务、步骤和命令。失联时不沿用旧停止能力，恢复控制前复查绑定、尝试和能力。

主会话网络错误、原生任务失败、命令退出和投递失败分别归属。查看、重新连接、同步快照不调用模型，不重派。继续会话、继续任务、重新执行是不同操作；不支持的操作不可用。先确认原生结果投递方：native 或 intercom 已接管的结果，不追加宿主唤醒。未知先对账，不因超时生成第二次工作。用量按尝试和覆盖范围记录；不能证明父子互斥则分项，不加总；缺失不是零。

## 5. 受管委派：一条命令、两份存储、一条结果路径

### 5.1 只加一个创建入口

在现有 [会话工具组](../../../src/daemon/mcp/groups/session-tools.ts) 增加 `scry_session_delegate`。必填 `clientRequestId`、`task`；可选公开标题、目标 Provider/Profile、上游与模型、思考强度，以及 `mode`（默认 `async`，可显式 `wait`）。默认继承发起会话目录。不提供任意路径、命令、授权参数、会话 ID 或任意父节点。宿主从活动调用解析父会话、父运行和工作区。

**子会话上下文（决策 B，已定）：** 父会话传给新子会话的首轮对话内容只有 `task`。不复制父历史，不自动生成或注入父会话摘要，不沿用父会话的原生会话 ID、交接游标或凭据。必要背景由发起方明确写入任务正文，或由子会话按已有授权主动读取。共享工作目录和继承模型配置不等于共享对话历史。任务正文只走受管消息通道，列表使用公开标题或序号，不直接截取 promptPreview。已有会话的追加消息和原会话恢复不受此规则影响。

- 返回 `taskId`、`parentRunId`、`sessionKey`、首次 `runId`、受理阶段和已解析的目标。受理不等于建档、开跑或完成。已受理但尚未建档时，返回预留身份和阶段，不生成可打开的假会话。单项失败不撤销兄弟。
- 既有 read / wait / interrupt 增加可选任务选择器，按父子关系校验后使用。保留原有会话级语义，不能把普通 read、界面展开、翻历史或状态查询当作消费结果。用任务选择器取终态正文才参与结果确认。不再同时增加另一套 task_list、task_status、批量 RPC 和独立调度器。
- 同一 Profile 未指定模型时沿用父会话的有效选择；跨 Profile 使用目标明确的默认配置，未配置且不能唯一确定时返回可选项，不猜第一个。显式目标不可用可刷新目录一次，只复查原目标。首次受理冻结目标，重试不因默认值变化换模。把模型、上游、effort 从意图传到受管 launch 的 preview、send 和回读；只改 MCP schema 不够。

### 5.2 一个可恢复的创建流程，不把 create 和 send 串成两次裸调用

Scry 的 `session.create` 当前拒绝 delegated 谱系，Agent 策略也未开放这项命令；普通对话创建使用随机 UUID 并独占写 JSON。**SQLite 的编排事务不能原子提交对话 JSON。** 不用 system 身份绕过限制，也不把空对话预先塞进侧栏。

1. **受理。** 在 `decide` 加窄命令 `session.delegate`，只允许真实活动且未停止的调用方。复用工作区、权限上限、撤销与消息门禁；目标尚不存在，不能假装已获会话对 grant。用宿主预留的目标身份校验创建资格。命令回执、父运行关系、预留的会话/首次运行 ID 与建档 effect 一起进现有事件日志和 outbox。纯决策不做文件 I/O。
2. **找回原请求。** 以发起受管会话和 clientRequestId 寻址，用稳定的调用意图做摘要，不含当前时间、重连 run、临时授权 ID 或重新解析的模型默认值。现有回执还按 actor 查找，且 actor 含 providerSessionKey；跨换键不能只查旧 actor。先校验当前调用者和归属，再按稳定委派键查原记录；优先复用消息请求索引的唯一性机制并区分 send / delegate。若已有相同意图，回原任务及最新状态；同键异参报冲突。不能仅复用“重复消息 → 拒绝”分支，也不另建通用幂等服务。
3. **建档。** effect 按预留 ID 独占创建对话，借用侧聊的指定 ID 和重入校验，不创建侧聊。文件已存在时复核委派来源、ID、cwd 与目标；不一致停止并记录冲突。崩溃后按原 ID 补齐，不再随机建一个。只清理能证明归属且未被使用的空草稿。
4. **首次发送。** 宿主确认建档后，以内部完成命令关联原委派，写入受管会话谱系、系统自动 grant、带 `parentRunId` 的 agent 首轮与派发 effect。尽量复用现有提交决策，不放开泛用 session.create。父调用自然结束不撤销已受理意图；停止、删除、撤销、用户接管或上下文变化必须重新判定。按已受理的有限执行依据派发，不伪造仍在线的 Agent，不沿用已撤销的工具凭据。首轮走真实受管发送，不用 auto 误插到用户刚启动的轮次。发送结果不明先查原运行和回执，不能重发。

### 5.3 结束、问题和结果交付

| 观察事实 | 对父会话的行为 |
|---|---|
| 子运行仍在执行 | 显示执行中；等待先取提交游标再读状态，订阅后补读消除读与订阅间的空隙。已有会话空闲不是判定条件。 |
| 子轮次已结束，仍有归属于该委派的工作或必要原生结果未投递 | 显示等待子任务；只追踪关联工作，不等整个会话所有后台进程。无关的常驻服务不挡结果。失联表示待核对，不当成成功。 |
| 子任务提出问题或等待审批 | 立即结束本次等待并展示阻塞项。问题能通过原渠道答复才提供答复入口；审批仍交用户，父 Agent 不代批。解决、过期、取消后撤掉排队的旧通知。 |
| 父调用超时、中断或 daemon 重启 | 停止等待不等于取消子任务。任务仍在，失效的等待转为待异步投递；重新核对是否已有结果或唤醒回执。 |
| 有明确终态和可用结果，或明确失败、停止 | 保存对应尝试的结果引用；无正文明确标示，不从无关后续轮次取最后一句。只有可证明送达才确认，不代表验收通过。 |

**唤醒时机（决策 A，已定）：** 沿用 t3code 的 [委派唤醒策略](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L3629-L3632)。协作组只是视图，不是投递条件。按任务与结果版本持久化待送、已关联唤醒、已确认或已撤销的事实，投影从事件重建。

- **默认异步**（`async` → `always`）：每个委派产生可交付的终态结果时立即尝试唤醒父会话，不等其他任务完成，也不要求父轮次先结束。父会话正忙则排队，不抢占。逐项触发不等于每项都新开一次模型调用。
- **显式等待**（`wait` → `settled_only`）：父轮次仍在同步等待时通过工具调用直接返回结果，不额外唤醒。等待超时、调用中断或重启使等待失效时，未消费结果转异步投递。结果与超时同时到达只能有一条路径认领；不能仅因服务端构造了响应就标已读。
- **只合并尚未启动的唤醒**：复用 `submitAgentWake`，稳定键含父会话、原父运行和投递代次。同一父运行已有排队唤醒时，去重追加结果引用；唤醒一旦启动，冻结该代，迟到结果保留待送，待本次唤醒结束后再安排下一代。不混合不同父运行，不修改已派发的命令。唤醒只带结果短摘要和引用，不回灌全量日志。
- **停止优先**：派发前复查结果是否已消费、是否仍有投递权。用户明确停止协作或撤销委派后，取消对应待发唤醒，不自动续跑。

### 5.4 停止与接管

协作树复用 `sessionCollaboration`，保留同一会话下不同任务的精确 ID，不能用合并后的展示行作为停止目标。区分停止本轮、取消委派、停止本组：取消要先阻止新派生，再撤销该任务未发首轮、排队续轮和未发唤醒，随后按运行身份请求停止仍归属它的工作。发送前和实际停止时都检查代次、权限和用户接管；他人插话、用户后续任务不级联。已完成的结果保留；原生节点只能按 Rotom 实际支持的能力控制，不能报告全树已停而漏掉未知项。

## 6. 分批交付与验收

| 批次 | 修改范围 | 必须通过的行为验证 |
|---|---|---|
| B0 观测 | 现有 Pi/Rotom 观察器与面板 | 同名任务不误合并；回执缺 ID 后精确补链；A 运行中、B 截断再补查，A 的可信度与活跃性不变；旧快照、迟到事件、隐私标题、命令失败均有反例。 |
| B1 身份与 V2 | 注册、池、队列、原生续段、历史、内置工具、跨 Provider 策略和客户端一起交付 | Pi 与 Rotom 同装不串会话；旧绑定接续及重复迁移不重放；外部同目录会话不出现。受管会话间发送、steer、排队与撤销走 daemon 真实入口。全权限跨 Provider 正例；提权、跨工作区、旧凭据、指纹变化校验失败为拒绝反例。 |
| B2 用户路径 | 会话摘要、看板、远端、恢复 | 运行中断后只同步不重派；桌面重开与 daemon 重启分测。桌面与手机身份、状态、任务归属相同；只读查看无模型调用；故障与用量按证据展示。 |
| C1 委派 | 新工具、宿主建档、首发与幂等 | 从零创建多个独立会话。受理后、文件写后、首次派发后分别中断再恢复；同键同参只执行一次、异参冲突、换键不重复建档。核对实际模型与 effort、目录、权限变化和部分失败。 |
| C2 两级协作 | 原生节点与受管委派联动 | 父会话中断、子轮次先结束、延迟回执、问题与审批、等待超时、唤醒已排队时又有结果、用户接管后取消；核对无漏送、无重复派发、无误停、无跨层双唤醒。 |

两项决策的必测反例：

- **唤醒**：同一父运行派出三个异步任务。第一个完成、另两个仍在跑时已生成唤醒；第二个在唤醒排队期间完成，合并为一次；第三个在唤醒启动后完成，进入下一代且只投一次。另测同步等待直接返回不唤醒、超时转异步、用户停止后不再续跑。
- **上下文**：父历史放入唯一标记，任务正文不含该标记。核对新子会话首轮实际请求只收到明确委派的任务内容，没有父历史、自动摘要或父会话续接标识。对照组将标记明确写入 `task`，应能收到；给已有会话追加工作仍保留目标自己的历史。

Rotom 补充独立安全标题、按尝试的实际模型和错误、任务通知关联、结构化命令生命周期、用量覆盖。按能力协商，不靠版本号猜能力。扩展 [双仓协议测试](../../../src/main/providers/pi-rotom-dual.integration.test.ts)，同时保留缺字段旧样本。先跑受控事件和隔离 daemon，再验真实 App、macOS/Linux、移动端和经明确授权的真实模型调用；未测项分别标记。本文不启动这些执行。

## 7. 源码对照与已定决策

以下是两版实现的定点阅读，非运行测试。“基”是 [Scry 指定基准](V2-baseline-ca5da011.md) ca5da011，“新”是此次对照的上游 dcf68471。除特别标注外，MCP 入口指 OrchestratorMcpService，编排决策指 Orchestrator。左列是上游事实，右列是本项目差异和设计决定。

| 链路 | t3code 源码与行为 | Scry 对照与取舍 |
|---|---|---|
| 1. 委派边界 | MCP [基 3079-3146](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L3079-L3146) · [新 3457-3523](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L3457-L3523)；[工具说明](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/toolkits/orchestrator/tools.ts#L100-L132)：单请求创建一个子线程，不带父历史。 | [session-tools:41-52](../../../src/daemon/mcp/groups/session-tools.ts#L41-L52) 发送必须有目标。新建独立入口，既有会话用 send；不做分组创建、跨机委派和第二套会话管理 API。 |
| 2. 目录与启动 | MCP [基 3148-3284](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L3148-L3284) · [新 3547-3674](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L3547-L3674)；ThreadLaunchService [基 1810-1833](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/ThreadLaunchService.ts#L1810-L1833) · [新 1959-1983](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/ThreadLaunchService.ts#L1959-L1983)。共享目录直接启动，需要准备工作区才延后；按命令占用准备权。 | 使用会话 cwd；不移植工作树准备工作流。受管 JSON 建档才是此处必须可恢复的准备步骤。 |
| 3. 模型选择 | MCP [基 1900-1932](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L1900-L1932) · [新 2173-2200](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2173-L2200)，[新 2036-2064](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2036-L2064)：区分继承与显式选择；目标不可用可刷新对应实例再解析。 | [message-approval:27-45](../../../src/daemon/message-approval.ts#L27-L45) 未携带模型；[message-launch:41-49](../../../src/daemon/message-launch.ts#L41-L49) 的用户队列能还原模型和 effort，但 [message-launch:102-130](../../../src/daemon/message-launch.ts#L102-L130) 的 Agent 路径没有。应复用目标构造，测试真实 launch 入参和首条模型证据，不能只看选择器。 |
| 4. 权限 | delegatedTaskModes [基 39-75](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/delegatedTaskModes.ts#L39-L75) · [新 38-75](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/delegatedTaskModes.ts#L38-L75) 区分请求和继承，拒绝越过父权限；只为不支持的继承模式找可用较窄档。 | [session-messaging:107-147](../../../src/daemon/session-messaging.ts#L107-L147)、[agent-policy:258-286](../../../src/host-runtime/orchestration/agent-policy.ts#L258-L286) 两处要一致。可继承的模式取该 Provider 受支持且逐列有效权限效果不超过发起方的目标；先按 `permission-policy.ts` 的逐 (Provider, 模式) 效果表比较（编辑、命令、网络、OS 沙箱），任一列更宽、缺失或不可比直接拒绝。不按全局 rank 自动映射同名档位，也不因 Provider 不同拒绝兼容组合；不能借同名档位臆造弱隔离。 |
| 5. 受理原子性 | 编排决策 [基 10639-10854](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/Orchestrator.ts#L10639-L10854) · [新 11856-12071](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/Orchestrator.ts#L11856-L12071)：检查父运行与节点，派生任务和线程 ID，产生父任务、子线程事件，再走普通 message.dispatch。 | [orchestrator:380-385](../../../src/host-runtime/orchestration/orchestrator.ts#L380-L385) 明确拒绝 delegated；[agent-policy:394-420](../../../src/host-runtime/orchestration/agent-policy.ts#L394-L420) 的 Agent 命令也有白名单。[conversation-lifecycle:38-90](../../../src/main/conversation-lifecycle.ts#L38-L90) 和 [conversation-store:188-198](../../../src/main/conversation-store.ts#L188-L198) 表明真实对话另写 JSON。借鉴一次逻辑受理，不能照抄一笔数据库事务。 |
| 6. 重复请求 | MCP [基 894-911](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L894-L911) · [新 976-992](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L976-L992)；回执 [基 17760-17797](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/Orchestrator.ts#L17760-L17797) · [新 19769-19801](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/Orchestrator.ts#L19769-L19801)。命名空间、操作和请求键派生命令；已有回执校验线程并读原事件。上游省略请求键时 [新 2260-2261](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2260-L2261) 生成新 UUID。 | [orchestrator:85-99](../../../src/host-runtime/orchestration/orchestrator.ts#L85-L99) 已比较 actor、命令 ID 和摘要；[session-messaging:98-123](../../../src/daemon/session-messaging.ts#L98-L123) 重复消息是拒绝。委派要求稳定请求键和可找回的回执；复用 [event-sink:337-395](../../../src/host-runtime/orchestration/event-sink.ts#L337-L395)，不加通用重试服务。 |
| 7. 谁在执行 | 父任务是 app_owned，子线程单独运行；新版 [新 3324-3333](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L3324-L3333) 区分原生执行路由。 | [session-collaboration:40-96](../../../src/daemon/session-collaboration.ts#L40-L96) 已按真实父运行、grant 与发送边构树；插话边不进入 owned。看板按根运行折叠，原生任务作为下一级只读或能力受限节点；不建协作组成员表。 |
| 8. 完成条件 | MCP [基 2059-2099](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L2059-L2099) · [新 2333-2379](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2333-L2379)：执行、等子工作、可取结果不同；追踪属于该任务的后续轮次和重启恢复。 | [session-source:353-383](../../../src/daemon/mcp/groups/session-source.ts#L353-L383) 以会话活动和最后运行为主，不能替代委派完成判断。活跃但无关的用户新轮次不能覆盖已交付结果。 |
| 9. 等待与读取 | MCP [基 2400-2453](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L2400-L2453) · [新 2698-2749](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2698-L2749) 先取序号再读，按事件类型监听；终态读取确认见 [基 2216-2247](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L2216-L2247) · [新 2510-2542](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2510-L2542)。 | [session:220-244](../../../src/daemon/mcp/groups/session.ts#L220-L244) 已有等待和超时，扩展任务条件并复查序号。不复制事件总线；桌面查看不代表模型已消费。 |
| 10. 等待失效 | MCP [基 2268-2311](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L2268-L2311) · [新 2564-2606](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L2564-L2606) 等待中断后升级为异步；ProviderRuntimeRecoveryService [基 841-865](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L841-L865) · [新 959-983](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L959-L983) 重启后不再依赖原调用。 | 给结果投递增加持久归属，复用 [agent-wake:36-75](../../../src/daemon/agent-wake.ts#L36-L75) 的排队与回执。原生唤醒仍走原路径；不能把受管结果交给原生层再投一次。 |
| 11. 子任务提问 | DelegatedTaskQuestionReactor [基 169-218](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L169-L218) · [新 180-238](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L180-L238)：等待者可直接拿到问题；问题消失后取消未发通知。 | 复用 Scry 问题与审批入口。先处理问题再等结果；不能等全部终结才告诉父会话，也不新增一套审批系统。 |
| 12. 多个结果到达 | 编排决策 [基 16288-16343](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/orchestration-v2/Orchestrator.ts#L16288-L16343) · [新 17941-18012](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/Orchestrator.ts#L17941-L18012)：已排队的唤醒吸收兄弟结果，已执行的唤醒不再追加，迟到结果保持待投递。 | 借鉴按代次合并，不复制独立组生命周期。不同父运行、不同接收者不能混投；排队命令只引用持久投递记录。 |
| 13. 取消 | MCP [基 3312-3420](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.ts#L3312-L3420) · [新 3702-3833](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.ts#L3702-L3833)：先查后代权限，执行时重验；取消与暂停不同，要处理未运行的队列。 | 不照搬“整个子线程都属于父”的假设。仅取消可举证属于该委派的运行、排队项和未发通知。原生 stop 只是请求，不能直接染成已停止。 |
| 14. 并发 | 新版增加 DelegateLaunches：[新 327-347](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/DelegateLaunches.ts#L327-L347) 按父任务选队首，[新 837-859](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/DelegateLaunches.ts#L837-L859) 计启动容量；[新 3789-3818](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L3789-L3818) 接到实际启动。 | 不照搬账户配额调度器。[orchestration-authority:104-113](../../../src/daemon/orchestration-authority.ts#L104-L113) 和 [orchestrator:104-114](../../../src/host-runtime/orchestration/orchestrator.ts#L104-L114) 已有宿主容量；[消息保护](../../../src/shared/session-messaging-limits.ts#L1-L12) 另有限频和 hop。遇拒绝逐项保留原因，不能把受理写成执行。 |

**回归参照，不是本轮跑过的测试：** 上游 OrchestratorMcpService.test 的调用者在提交后离开 [基 2501-2606](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.test.ts#L2501-L2606) · [新 3055-3070](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.test.ts#L3055-L3070)、等待中断后异步唤醒 [基 2851-2870](https://github.com/pingdotgg/t3code/blob/ca5da0111d056d7926e6990dd1f8113f8090c848/apps/server/src/mcp/OrchestratorMcpService.test.ts#L2851-L2870) · [新 3344-3363](https://github.com/pingdotgg/t3code/blob/dcf684719af4dbfefa6ab4b5f667a093d710ebb6/apps/server/src/mcp/OrchestratorMcpService.test.ts#L3344-L3363)。在 Scry 增加 JSON 落盘前后崩溃、用户接管、新身份回读旧回执和跨层重复送达四个差异用例。

### 产品决策（已确认）

- **A：逐项唤醒，排队合并。** 采用 t3code 的异步与同步等待语义，见第 5.3 节。父 Agent 可以边收边验收；结果分时到达可能增加模型调用。
- **B：只传任务正文。** 新建子会话不继承父对话历史，也不自动附加摘要，见第 5.1 节。

沿用 §2 决策记录（2026-12-25 维护者明确）的默认创建、跨 Provider 兼容互通、不新增固定并发和深度上限、共享 cwd、只管 Scry 内启动的会话；覆盖关系与旧第一切片草案见 §2。现有全局运行容量与消息保护不是本次新增额度；如要改动这些既有保护，单独评估，不随 Rotom 接入放宽。
