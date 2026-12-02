# 轮次生命周期与版本记录

[返回 CLI README](../README.md)

## 0.2.81 按会话采集：直写收件箱合同（Inbox Contract v1）

- `recorder capture start`（同步与 `--defer`）的 `transport` 新增 `inbox` 字段（`schemaVersion: 1`），显式公布本会话收件箱目录、序号提示文件、attention 索引标记与 attention 目录锁路径，以及允许随条目保存的 `uploadEnvKeys` 白名单。
- 宿主门卫可直接按该合同原子落盘 `QueuedHook`（`schemaVersion: 1`、`kind: 'hook'`、`captureMode: true`、原始宿主 `payload` 与 ISO-8601 `arrivedAt`），无需在每个活跃事件上冷启动 Node CLI：
  1. 校验 `transport.inbox` 中所有路径位于工作区 `dataRoot` 内且不经过符号链接；
  2. 获取 `attentionLockPath` 目录锁（`owner.json` 写 `{pid, createdAt, token}`，按既有死进程规则移入 `recovered/` 恢复）；
  3. 持锁期间先创建 `attentionMarkerPath`（索引优先，首次创建 fsync 父目录），递增 `sequencePath`（最佳努力，不要求 fsync），再以 `O_CREAT|O_EXCL` 临时文件 + `fsync` + `rename` + 目录 `fsync` 原子写入 `<15位毫秒>-<9位序号>-<uuid>.json`；
  4. 落盘后非阻塞唤醒守护进程（对 `transport.socketPath` 发 `POST /v1/wake`，守护进程未启动时后台拉起 `recorder start`，钩子不等待其结果）。
- `replayQueuedHooks` 对外写 `captureMode: true` 条目补齐与实时钩子一致的预处理：遵守 `stopRequestedAt` 停止栅栏、忽略 synthetic / Codex 内部标题提示、识别 Codex subagent transcript 标记，并在 `PreToolUse` 重放时调用 `recordCaptureRepositories` 发现嵌套仓库。

## 按会话采集：初始化中断与重复 start

- 新 claim 只在基线初始化和控制状态持久化完成后返回 `started`。遇到未完成初始化的旧 open，拒绝认领，不重新制作历史基线。
- 0.2.92 起，Qoder 顶层 `Stop` 同会话的 `parent_request_set_id` 与开场钩子的 `request_set_id` 精确相等时，可确认归属，只免 180 秒的归属等待。后台任务未报完成仍走原宽限。只有在 `serve` 处理或重放该 Stop 时，身份或最终回复未落盘才保持待提交，等待预算为 **10 秒**。巡检初始间隔 1 秒，无进展时按 2、4、8 秒退避，间隔最多 15 秒；在到期后的首次巡检按证据降级，不承诺恰好 10 秒落盘。direct 或冷启动回退到本进程的 Stop 当场按现有证据提交；只有 `serve` 持有短等待。direct 不启动任何后台进程，默认传输保留原来的后台启动尝试。替换轮次的新提问也结束等待，当次提交旧轮并建立新轮基线。始终未读到转录则标转录不可用，但保留可归属的 diff；读到了却没有匹配轮次，仍按身份不匹配降级；身份已匹配但没有最终回复时标明证据不完整，保留可归属的 diff。会话状态只记录最近 **32 轮**的请求 ID（固定大小、覆盖邻近迟到事件、不回扫历史）：仅命中较早轮次才按旧 Stop 拒绝，且不刷新当前暂缓。缺失、类型不符、复用冲突或未知 ID 保留原防护条件及其 180 秒宽限；后续工作可撤销暂缓。`SubagentStop` 和子 agent Stop 算活动，可撤销父轮暂缓，但不参与顶层归属或封箱；托管轮次不额外写事件。可解码的 1.1.91 留存样本没有 `SubagentStop`，未观察到晚于顶层 Stop 的子事件；这不是对该顺序不可能发生的保证。此字段语义已在 **Qoder 1.1.91 和 1.1.93** 的原生载荷核实；1.1.93 的会话首轮、同会话次轮和独立短问答均使用相同字段配对。未知值不会触发拒绝。
- 有原生轮次 ID 但暂不能核实的 Qoder Stop 会先持久化。巡检只检查原生 ID 与当前请求的映射，不以回复内容或父链放行；匹配才收尾，明确不匹配撤销待封箱，不能靠经过 180 秒把它认成本轮。始终无法核实时，按已有的 closing 过期窗口（自最后状态写入 24 小时）以中断和强制原因降级，不归属未确认的终态。匿名 Stop 没有首轮提前放行。`recorder.log` 只写归属结果 `matched` / `stale` / `unproven`、暂缓原因、结果与等待毫秒数，不写字段值、内容或路径。
- 58 组真实 1.1.91 样本重放：请求 ID 到达即匹配 58/58（按请求 ID 选样；另有 57/57 独立复核），已知其他轮次误认 0/32。回复文本相等和唯一转录父链在到达、+1 s、+5 s、+30 s 的本轮命中同为 0/58、57/58、57/58、56/58；其他轮次分别误认 0/22、1/22、1/23、1/26 和 12/22、12/22、12/23、16/26。两者同时成立仍无法区分两轮相同回复，因此不用于归属或兜底。
- 用同一批 58 组样本重建 Stop 到达和 +5 秒的转录前缀，以 `a7b1cfede` 的提交逻辑分别生成记录。56 组在两端均提交且到达时身份已匹配，另 2 组未形成可比记录。56 组中，正文和用量分别变化 56/56（100%），工具 0/56，diff 状态 0/56。Git 使用独立、相同的合成基线和改动，只比较状态，不推断历史真实 worktree 的 diff。正文和用量均高于 5% 门槛，故有巡检时，身份已匹配但没有最终回复也短等；+5 秒已观察到主要证据差异，10 秒预算给写入与退避巡检留余量，不用原 180 秒宽限。
- 原 58 组因日志滚动无法复现。以下为**现存 59 组 Qoder 1.1.91 的替代回放**，不是原样本的验收。按 Stop 日志时间截取转录前缀，调用生产解析器和最终回复判断：到达 / +1 s / +5 s / +10 s 的「完整且识别最终回复 / pending / 到期降级」分别为 **0/59/0、57/2/0、57/2/0、57/1/1**。到达时 `stop_reason` 为 `tool_use` 49、缺失 10；其后三个时点都是 `end_turn` 58、缺失 1。缺失的 1 组到期仍没有匹配轮次；另一组 Stop 到达时仍有未完成后台任务，独立宽限未到。这是证据判定重放，不是实机提交时延。+5 s 前完整判定为 **57/59（96.6%）**。
- 替代样本清单：[`qoder-stop-1.1.91.json`](../../../docs/performance-experiments/fixtures/qoder-stop-1.1.91.json)，只保存 SHA-256 样本标识、开场和四段前缀摘要。用本地留存日志重放：`python3 -B scripts/qoder-replay-sample-input.py | node scripts/replay-qoder-stop-samples.mjs packages/turn-recorder-cli/dist docs/performance-experiments/fixtures/qoder-stop-1.1.91.json`。不要另存管道中间输入；日志滚动丢失样本或摘要变化时，重放会报错而不是补样。
- 0.2.91 起，Qoder 的 `UserPromptSubmit` 可在转录落盘前完成 claim 和 Git 基线。只接受 hook 与 claim 同报、不含 `..` 的绝对路径和确实不存在的文件项。0.2.92 起，钉住最近现存祖先的真实目录，最多容许其下缺三层目录。59 份 Qoder 1.1.91 路径均为 `<配置根>/projects/<项目键>/<会话>.jsonl`；从现存 HOME 起，配置根、`projects` 和项目键正好三层。会话和宿主标识仍须匹配；文件尚不存在不算已取得转录证据。后续 hook 或恢复只在钉住的路径出现普通文件且其真实路径完全相同时才读取；后来出现的目录或文件符号链接不能替换它。收尾时还没出现则明确标转录不可用。
  - `beginCaptureTurn` 的 `synchronousClaim` 只在同步处理这条 `UserPromptSubmit`、且转录仍未落盘时省略 `baselineAt`。基线仍照常建立，完成初始化才返回 `started`。`baselineAt` 在这里不是所有基线的时间戳，而是“可能在轮中才建基线”的标记；省略它只是不因 `baseline_after_turn_start` 把本来可用的 diff 标成 `partial`，不改变其他证据缺口。
  - 收件箱里的认领先返回 `queued`，不表示已经建立基线。`serve` 重放时才初始化；无论转录是否已经出现，都不享受同步例外。首轮若产生原本可用的 diff，仍标 `partial` / `baseline_after_turn_start`，因为入队到建立基线期间的改动可能没有被捕获。已有转录的 `CaptureStart` 也不享受此例外。
  - 0.2.93 起，Qoder 首条 `UserPromptSubmit` 认领保留原开场事件和载荷的精确指纹，无论转录是在入队前、重放前还是重放后出现。CodeLens 排在认领后的同一提问事件不会替换刚开启的轮次；不会用提问文本或请求号放宽开场去重。真实的中途 `CaptureStart` 保持原行为。
- 已开启的同一 `captureId` 再次 start 返回 `already_started`。如果当前轮次仍为 `initialization=pending`，ACK 的 `warning` 写明 `capture baseline initialization was interrupted; the current turn diff is unavailable`。这只确认会话采集仍开启，不证明当前轮次有完整基线；排除路径仍按并集合并。
- 该轮经 Stop 或恢复封箱时，已开启的 diff 采集标为 `unavailable`，`omissionReason` 写明基线初始化被中断。后续工具发现的迟到基线也不能补齐先前缺口，不发布为 `available` 或“没有改动”。其他可观测记录仍正常保存。
- 封箱后，同一会话的下一轮重新初始化基线并继续采集，不把中断状态延续到后续轮次。显式关闭 diff 采集的配置仍记为 `disabled`。

## 未发布：Stop 之后的判定、仓库扫描预筛与合法 JSON 截断

- **收到过本轮 Stop 的轮次记 `completed`。** 之前，一轮已经收到自己的 Stop（例如为后台任务延迟封箱、随后被唤醒取消封箱继续工作），下一轮提问在静默窗口内到达时，这一轮会被封成 `interrupted` / `superseded_by_next_turn`。现在 `open.json` 用 `stopObservedAt` 记住「本轮终态曾到达」，取消封箱不会抹掉这个事实；没收到 Stop 就被下一轮顶替的轮次仍是 `interrupted`，结束时间仍是最后可信活动。SessionEnd 不是 Stop，不写这个字段。后台唤醒的接续逻辑不变：已封箱的叫醒新开接续段，静默窗口内的叫醒仍延长同一段。
- **每轮仓库扫描先做便宜预筛。** 仓库在轮次开始时干净时，基线就是那个起点提交，不需要冻结工作树快照；收尾先跑一次 `git status --porcelain=v2 --branch --untracked-files=normal`，只有状态非空、HEAD 移动、或本轮工具事件点到了该仓库内的路径，才走完整的 discovery/targeted/fallback 采集。被跳过的仓库在记录里标 `diff.collection.strategy: 'unchanged'`（`evidence: 'git_status'`），不冒充「算过一遍的空 diff」。检查失败、超时或无法证明时一律走完整采集，跳过只可能省工，不可能藏改动。`SCRY_TURN_DIFF_STRATEGY=full` 和 `forceFull` 仍强制完整采集。
- **截断后的 JSON 仍是合法 JSON。** 孤立事件等 JSON 正文超出字段预算时，之前是在字节边界上切断 JSON 文本（`encoding: 'json-fragment'`），读回来无法解析。现在按值结构裁剪：超长的字符串换成 `{"storage":"truncated","originalBytes":N,"preview":"…"}`，结构与其余字段保持原样；结构本身装不下时用一个写明原始字节数的 marker 代替整个正文；连 marker 都放不下时按 omitted 处理（不留不可解析的前缀）。`encoding` 保持 `'json'`，历史 `json-fragment` 数据仍照旧读取。
- 以上只影响新轮次与新写的正文，不重写历史记录。

## 未发布：没有终态事件的轮次如何收尾，以及结束时间的证据等级

- **没有终态事件的开放轮次不再永远挂着。** Qoder、Claude、OpenCode 不往 transcript 里写终态状态，只有 Codex 和 Pi 会写；恢复逻辑之前只认「transcript 解析出终态」，所以这些宿主一旦丢了 Stop，`open.json` 就永远停在 `open`，也不会进入提交队列。现在恢复按证据分级处理：
  - 会话真的结束（收到 SessionEnd）：按 transcript 已有内容收尾，`reason: 'session_end'`。
  - transcript 最后一条回复已结束（`stop_reason` 不是 `tool_use`）、身份匹配成功、且该会话的文件已静默超过 30 分钟：按 transcript 收尾，`status: 'completed'`、`reason: 'expired'`，结束时间取最后一次可观测活动（下界），`quality: 'estimated'`，`omissionReason` 写明用了哪个 `stop_reason`、静默了多久。
  - 只有 `scry recorder recover --expire-open`（或宿主明确报告子进程已退出）才强制收尾仍无证据的轮次，记 `interrupted`，`termination.quality: 'estimated'`、`reason: 'expired'`，`omissionReason` 写明是恢复收尾以及用了哪条证据。后台/守护进程的自动恢复绝不使用这一条。
  - 还在等工具结果（`stop_reason: tool_use`）、有未完成的后台任务、transcript 读不到或身份对不上的轮次一律保持 open：静默本身不是结束证据。
- **结束时间的证据等级说清楚。** 收到本轮 Stop 时，`completedAt` 取 Stop 事件时间，`termination.quality` 为 `exact`，`completedAtSource` 记来源（`provider_terminal_event`：宿主自带时间戳；`recorder_observed_terminal`：宿主不写时间，取收到 Stop 的时刻）；Stop 之后还有本轮工作（后台唤醒、继续干活）时不采用这个时间，退回最后可观测活动并标 `estimated`。没有 Stop 而被下一轮顶替、按 transcript 推定结束、或会话结束时收尾的轮次，结束时间都是下界，`quality: 'estimated'`，`termination.omissionReason` 写明原因。
- **哪些证据够标 `exact`。** 只有两种：收到本轮 Stop 且其后没有本轮 Agent 工作（claude / codex / qoder / pi 都会发 Stop，时间用事件自身或收到时刻）；或宿主终态事件自带时间戳（`provider_terminal_event`）。以下几种一律 `estimated`：transcript 解析出的终态（Codex / Pi 的 transcript 会写终态状态，时间是最后一行时间，不是宿主声明的结束）、recorder 自己观测到的 idle/会话结束（OpenCode 的 idle 通知没有按轮次的时间戳，SessionEnd 是 Scry 的观测而不是 Provider 的结论）、最后可观测活动、以及按开头时间兜底。
- **health 能看见卡住的轮次。** `health.json` 新增 `openTurns` 与 `staleOpenTurns`（静默超过 30 分钟且未进入收尾的 open 轮次）；`scry status` 的 `openTurnsPending` 改为「等待收尾 + 仍 open」，不再只数 `closing`/managed 轮次，`scry records verify` 的 advisory 与 `scry doctor` 的 `turns.stale` 一并列出；doctor 逐条给出该轮最后写下东西的时间、已静默多久、是否仍在增长（还在增长的是慢，不是卡住），健康计数里的 `pendingCount` 只数等待收尾的条目。`scry recorder recover` 输出 `{recovered, pending, expired}`，`expired` 只统计被迫收尾的轮次。

## 未发布：OpenCode / Pi 终态收敛

- OpenCode 插件把原生 `messageID` 作为同轮 `turn_id` 贯穿 start、tool 与 idle 终态。已知轮次不再因为缺少身份而进入 180 秒陈旧终态宽限期；无法取得原生消息身份时仍保留原有保守路径，不猜测。非交互进程收到 `SIGINT` 且只有一个活动轮次时，插件同步提交该轮 `interrupted` Stop 后再重新发送信号；存在多个活动轮次时不猜测目标，保留 open 状态供后续真实终态或恢复处理。
- Pi 扩展在进程收到 `SIGINT` 时，先按队列顺序持久化当前轮次的 `interrupted` Stop，再移除自己的监听并重新发送同一信号。这样保留原生信号退出语义，同时避免非交互 `pi -p` 直接退出后遗留永不收口的 `open.json`。
- 两项修复只影响新轮次，不重写历史记录。OpenCode 工作区需要 repair/re-init 更新生成插件；Pi 需要更新并重新加载用户级扩展。

## 0.2.76 `--expire-open` 只认进程证据、采集路径带上宿主 pid、可按会话收尾

- **采集接收器过去不带宿主 pid。** CodeLens 会话的事件经 `.scry/capture/receiver.sh` 投递，脚本只带 `x-scry-capture-mode: session`，采集路径（`serveCaptureRequest` → `applySessionCaptureHook` → `handleRecorderHook`）也不传投递进程，因此采集轮次的 `open.json` 里 `host` 一直是 `null`，`--expire-open` 对它们永远没有进程证据。0.2.76 起 receiver 与 `provider-hook.sh` 一样带 `x-scry-client-pid: $$`，daemon 与 CLI 兜底路径都把该 pid 的进程链记入 `open.json`；claim 打开的第一轮也记录发起采集的进程链。
- **宿主状态未知时不再收尾。** 0.2.75 只在 `running` 时否决，`unknown`（没有 `host`、旧钩子脚本不带 pid、进程表读不到）会直接收尾，与「核对不到就当作还在跑」的说明相反。0.2.76 起只有 `gone`（每个记录过的进程都被确认是同一进程且已不存在）才收尾；`unknown` 一律保持 open，`scry doctor` 与 `turns` 检查写明 `host: unknown` 与静默时长，让人看见为什么没收。
- **可按会话收尾。** 以前 `--expire-open` 是全工作区开关：只要有一个轮次判断不了宿主，自动调用方就不敢带这个开关，其余本可收尾的轮次也一起卡住。新增可重复的 `--session <id>`，只在 `--expire-open` 下有效，只对列出的会话做强制收尾；不带 `--session` 时保持原行为（仍是全工作区，但仍只收有进程证据的轮次）。
- 三项只影响新轮次与新的收尾决定，不改写已发布记录。

## 0.2.75 `recover --expire-open` 可用性与收尾门槛

- **0.2.74 及更早的 CLI 没有注册这个开关。** `--expire-open` 会被参数解析当成未知选项，以 `unknown option: --expire-open` 退出 1；`scry doctor` 文案推荐它，CodeLens 每 15 分钟对开启了 scry 的工作区自动调用它，两条路径此前都拿不到任何收尾结果。0.2.75 起 `--expire-open` 是已注册的布尔开关，`scry recorder recover --expire-open` 正常执行并输出 `{recovered, pending, expired}`。
- **它自带两道门槛，因为它会被定期自动调用，不能等同「操作者此刻断言进程已退出」：**
  - 静默窗口：轮次写下的文件（存下的事件与 transcript）必须已经静默满 30 分钟，没人再写就说明不了「还在思考」，30 分钟也远大于审批等待以外的常规工具等待；仍在增长的一律不动。
  - 宿主进程：开启轮次时把投递事件的进程链（钩子脚本的 pid 及其 3 层父进程，不含 init）记进 `open.json` 的 `host`，收尾前逐个核对 pid 与启动标记；只要还有一个在跑就不动，因为它们可能只是没在写文件（等人审批、等长工具、人离开键盘）。核对不到（旧轮次没有 `host`、旧钩子脚本不带 pid、进程表读不到）时不收尾；该行为在 0.2.76 收紧，见下节。

## 0.2.52 sequence 水位、投递空洞与丢失结果恢复

- sequence 分配改为持久化已发号水位：提交锁内先 durable 写入再写 record，删除最新 record 或删光 records 后不再复用号。`doctor` 新增 `records.sequence`，水位高于现存最大号时报 warn。
- 号上完全没有 record（崩溃跳过或被删）时 ACK 可以越过，但先写有上限的区间证据 `delivery-outcomes/<指纹>/absent-sequences.json`（合并区间、最多 32 段、`count` 精确、`truncated` 标记）。`doctor` 列出这些号。
- record 还在但投递结果丢失时保持 fail closed：drain 返回 `pending: null`（未知，不是 0），不再让 catch 二次抛出把后续投递全部卡死。
- `scry recorder notify-retry --sequence N` 除活动死信外，也接受「有 record、无 outcome」的号并重新投递；`doctor` 写出该 sequence 与这条命令。接收方按 `recordId` 去重是前提，自动 drain 仍 fail closed。
- shell hook 对确定未送达（调用失败或 HTTP 4xx）清除 `SCRY_RECORDER_DAEMON_TRIED`，下次会重试；其他不确定响应保留原行为。

## 0.2.51 CLI 重复工作消除与 Pi 终态修复

- 完整 Git discovery 确认零候选时复用既有快照；相同 tree 不再重复 diff，不减少仓库检查范围。
- 会话汇总按 record 对象一次分组，避免重复关联工具调用；`turns verify` 复用同一批已校验记录计算身份覆盖，仍完整扫描 canonical 文件。
- Pi 模型失败和取消分别保留为 failed/cancelled；成功重试不会继承旧失败。错误信息有界保存，截断明确标 partial，不修改历史记录。
- 保留 0.2.50 的独立 ACK 游标与原有 trust、at-least-once 合同。未提供会话选择性读取或历史缺号修复。

## 0.2.50 按通知身份隔离 ACK

- 每个 hook fingerprint 的 ACK 单独保存在 `.scry/notifications/commit-hooks/<sha256>.json`，不同 App / CLI 身份不会互相覆盖。
- 旧 `commit-hook-state.json` 只读保留，旧 App 可以继续使用它。同一指纹的有效旧 ACK 与新文件取较大值，并在下次投递时持久迁移；只读查询不迁移，不同指纹绝不借用 ACK。
- 每个曾确认投递的身份保留一个小文件，不自动删除历史游标；读取只定位当前身份，不扫描历史身份目录。bundle 变化仍需新身份独立 ACK。
- 失败日志区分启动失败、退出码、信号、stdin 与超时，不保存原始 stderr。ACK 表示回调成功接收，不等于外部上传成功。
- 降级到旧 CLI 不会理解这些独立游标，可能再次重放；消费者仍须遵守既有 at-least-once 去重合同。

## 0.2.49 锁超时排队修正

- **hook 等锁上限从 10s 改为 3s**（`HOOK_LOCK_WAIT_MS`）。0.2.48 的等待与 Provider 工具 hook 的 10s 超时相同，宿主可能在事件入队前就杀掉 hook；现在 3s 后即写入 `inbox/`。`recover` 与 managed 路径仍等待 10s（`SESSION_LOCK_WAIT_MS`）。
- **重放沿用真实到达时间**：0.2.48 把入队时刻（等锁结束后）当作到达时间，重放出的工具 / 轮次开始时间会晚约一个等锁周期；现在取 hook 进入时的时间。

## 0.2.48 完整性修复（模型 / Context / 锁超时 / guardian）

只作用于之后生成的新记录，不改历史文件、recordId 或 outbox。

- **Codex 模型与 Context**：rollout 的 `turn_context.model` 与 `token_count.info.model_context_window` 现在进入用量证据。一轮只有一个模型时写 `usage.value.model`（`provider.modelStatus=observed`、`modelSource=usage_event`）；同时有窗口和本轮最后一次请求的 `last_token_usage.input_tokens` 时写 `contextTokens`/`contextWindow`（`contextUsageSource=codex_rollout_last_usage`）。一轮出现多个模型时不挑选，模型与 Context 都留空。
- **lifecycle `context_usage` 入参**：`{ context_tokens, context_window, model, provider? }`，由集成层在轮次结束时读取宿主自己的 Context 计量。三个必填值都合法才写入（`contextUsageSource=lifecycle_context_usage`），缺任何一项整体丢弃，不用猜测的窗口配对。子代理上下文不归入主轮。
- **锁超时不再丢事件**：session 锁或维护门在 10s 内拿不到时，事件持久写入 `runtime/<provider>/<session>/inbox/`，hook 返回 `pending`；下一个持锁的 hook 或 `recover` 按到达顺序重放，并沿用原到达时间。旧实现直接计入 `droppedEvents`。重放是至少一次语义，依赖既有事件 id / start 指纹去重；重放本身失败仍计入 `droppedEvents`。
- **Codex guardian 子代理**：guardian 复用父 `session_id` 且没有 `agent_id`。Scry 读取 `transcript_path` 指向的 rollout 首行 `session_meta.source.subagent` 识别它：其 prompt 归入当前父轮，不再顶替父轮（旧实现会提前结束父轮并让后续父轮事件成为 orphan）；没有打开的父轮时忽略。识别标记是 recorder 内部字段，入参中的同名字段会被剔除。

## 0.2.42 模型可观测性、Hook 覆盖率与回合角色

新记录显式说明「为什么这里是空的」，只作用于之后生成的记录，不改历史文件、recordId 或 outbox：

- `provider.modelStatus`：`observed` / `unobserved` / `incomplete` / `conflict`，配 `modelSource`（`provider_model_event` 或 `usage_event`）与 `modelOmissionReason`。旧行为是三种不同原因都静默省略 `provider.model`，消费端只能去猜请求模型。现在 `observed` 才允许把 `model` 当事实且必须带 source；其余状态一定没有 `model`/`modelSource` 且必须有原因。一轮里报了多个模型只报 `conflict`，不挑一个、也不回落到 usage 模型。`usage_event` 表示这是**被计费**的模型，不是被请求的模型。
- `hooks` 证据段：只要数组里还有 `status: "unknown"` 的运行（宿主只投递了生命周期事件、没有逐 hook 结果），整段就是 `partial + inferred`，`omissionReason` 写明「N of M 个运行没有观测到结果」。旧实现在“部分有结果、部分只有投递”时整段判 `available/exact`，于是下游把派生的 `failed=0` 读成「Hook 成功率 100%」。**`hookFailedCount=0` 不是成功率分母**，除非整段是 `available`。
- `turnRoleStatus` 与 `turn_role` 入参：`{ session_id, role, source, parent_id?, reviewed_session_id? }`，由**驱动该会话的进程**在事件发生时声明，session 必须与该生命周期事件一致，子代理上下文不归入主轮，所有值限定长标识符字符集。合法时写 `turnRoleStatus=observed` + `turnRole`；显式非法写 `conflict`；未声明写 `unobserved`。
- **未声明就是 `unobserved`，不是主 Agent 回合。** 同一 sessionId 下的轮次可能是人发起的，也可能是编排器注入的，Scry 不区分也不猜。固定文案前缀（例如把审批历史抄进 prompt）是诊断信息，不是身份边界，不得用正则反推角色；消费端不得拿 `turnCount` 当真实用户回合数或人工介入次数。
- 这些字段不是签名或执行授权，调用方负责真实身份与发送时刻；异步重试必须发送原快照。`turn_role` 与 `task_context` 一样属于保留字段，集成层应确保它来自可验证来源而不是宿主/用户 payload。
- 安装示例对应待交付源码版本，不代表已经发布或升级本机 CLI。

## 0.2.41 原生模型与显式任务关联

独立 CLI 的 lifecycle 输入新增两组可选元数据；只作用于之后生成的新记录，不改历史文件、recordId 或 outbox：

- `model_ids: string[]` 与 `model_ids_complete: boolean`：由集成层从本轮真实模型消息取得，最多 64 个 ID。全部观察完整且去重后只有一个模型时才写 `provider.model`；缺失、非法或多模型不选择默认/最后一个模型。不依赖 token/cost 是否可见，也不从 CLI 配置推测。
- `task_context: { task_id, task_generation, session_id, turn_id }`：由受信调用方在事件发生时核验其工作流状态，冻结到原事件；Scry 不读取任何调用方私有工作流目录，也不从 prompt/业务工单推断。session 必须与该生命周期事件一致，子代理上下文不归入主轮。一轮只有同一个 task/generation 时写根 `linkedTaskId`、`linkedTaskGeneration` 与 `taskLinkStatus=bound`；冲突/非法上下文写 `linkedTaskId:null, taskLinkStatus:conflict`，没有上下文为 `unbound`。数值 `generation` 仍是 Scry 自身轮次代号，不被工作流字符串覆盖。
- 调用方负责真实身份与发送时刻；这些字段不是签名或执行授权。异步重试必须发送原快照，不能在 worker 中查最新绑定。managed canonical 提交路径不从 standalone hook 推断关联，需由对应生产方另行对接。
- 消费端必须区分根字段**缺失**与**显式 null**：后者禁止正文猜测及历史回填；不支持此契约的服务端应先升级，再启用新客户端。不能用空白 user 文本或伪任务哨兵绕过。服务端按整个 session 展开指标的既有规则不因新增工作流 generation 字段自动改变。
- 安装示例对应待交付源码版本，不代表已经发布或升级本机 CLI；App 私有 CLI 与全局 CLI 仍是独立分发面。

## 0.2.40 Qoder Credits 采集

- 新记录的 `usage.value.credits` 独立保存 `status`、`quality`、`source` 与 `value: { provider: "qoder", unit: "credits", scope: "main", amount?, knownRequests, missingRequests }`，不进入 `costUsd`。
- 独立 CLI 从本轮原生日志按用户身份/parent 链关联请求；App managed 模式从本轮 SDK 主会话消息采集。按 request/message ID 去重，只使用折后 `credits` 和明确的 `billable`；忽略会话累计 `total_credits`、折前 `original_credits` 和 replay/fork 副本。
- 数字为实测子集：有已知请求时为 `partial/exact`，子代理、缺失/冲突计量不猜测；没有已知金额时 `unavailable` 并省略 `amount`。明确非计费请求可以是 0，不等同于整轮免费。
- `scry turns summary [sessionId|--all]` 输出 `usage.credits`，包含独立金额、单位、来源与覆盖轮次；旧 Qoder 记录没有此字段时算覆盖缺失，不补零、不自动重写历史。
- App 用量页优先使用与 managed record 同源的已保存证据，旧 archive 缺字段时才读取原生日志补充，同一轮不会将两份 Credits 相加。无终态 result 的已观测用量也保留；Credits ledger 不重复计入已有 Token 行。
- 升级需要安装实际 hook 使用的 CLI；App 私有 CLI 随 App 打包更新。仅修改源码不代表 npm 已发布或本机安装已升级。

## 0.2.39 用量与子 Agent 证据修复

- Codex 的裸 `spawn_agent`、`multi_agent_v1__spawn_agent` 和分离的 namespace/name 在 rollout 与 hook-only 路径统一记为 Agent；不把未知 namespace 或 MCP 同名工具误判为子 Agent。
- OpenCode 初始化零值不算终态用量；按 message ID 覆盖更新，只累计终态实际存在的有限非负数。合法的终态零值保留，缺字段不补零。
- 完整计数仍走 `usage`；不完整的已观测计数走 `usage_partial`，新 recorder 保存为 `partial/exact`（数字是实测子集，不是整轮总量）。旧 recorder 不认识该字段时保持 unavailable，不会把子集误记为 exact 总量。`usage_complete:false` 也可显式标注既有 usage 输入不完整。
- 修复只影响新记录。不会重写历史 category、补造 stop/耗时/token，或修改已安装 CLI/插件；源码版本、实际 hook 使用的 CLI 和生成插件需要分别核验。
- `calls.total=null` 可能表示分类覆盖不足；`modelTiming=response_intervals/estimated` 不等同于精确 API 耗时，不能通过补零或升级 quality 消除。

## 未结束的轮次与终止时间

一轮从 `UserPromptSubmit` 开始、`Stop` 结束。Provider 被 `kill -9`、崩溃或终端被直接关闭时,结束事件永远不会到,这一轮会停在 `.scry/runtime/`。

**`completedAt` 只能来自这一轮自己的证据。** 0.2.38 之前，未收到 `Stop` 的轮次会被下一次 `UserPromptSubmit` 的时间收口，把用户的空闲等待算成 Agent 执行时长（实例：17:26 真实中断被拉到 17:49，时长虚增至 ~36 分钟）。现在下一次输入只触发收口，**不再作为上一轮的结束时间**。

每条记录新增 `termination` 证据，说明结束时间怎么来的：

| `completedAtSource` | 含义 | envelope |
|---|---|---|
| `provider_transcript` | Provider transcript 的终态时间 | available/exact |
| `provider_terminal_event` | 终止事件自带的显式时间 | available/exact |
| `recorder_observed_terminal` | 终止事件到达时 Scry 自己的时铟 | available/estimated |
| `last_observed_activity` | 无终止事件，取最后一次真实活动（**下限**） | partial/estimated |
| `turn_start` | 既无终止事件也无活动，结束时间未知 | partial/inferred |

`reason` 区分 `provider_terminal`、`session_end`、`run_ended`（managed 运行边界）、`superseded_by_next_turn`、`expired`（读端容忍未知的非空字符串以向前兼容，写端仍只写已知取值）。可选字段 `cause` 标注更具体的终止原因，例如 `cause: "host_exited"` 表示可靠宿主进程链确认全部退出且静默满 30 分钟后的自动封箱（此时 `reason` 仍为 `expired`，保证旧版读端忽略 `cause` 后可安全回退读取）。早于 0.2.38 的记录**没有**这个字段；缺失只代表 legacy，不能当作结束时间可信。

- `status !== 'available'` 时，`durationMs` 是下限而不是完整时长；turns summary 的 `wall` 同时给出 `exactEndTurns` / `boundedEndTurns` / `unknownEndEvidenceTurns`。看板的用户等待区间应从 `completedAt` 之后开始。
- 超出轮次窗口的时间戳（早于 `startedAt`、或超出本地时钟 60s 以上）不被信任，会退到下一个可信来源。

## generation 连续性诊断（只读）

generation 由本地开始路径发放，所以“某个 session 的已提交记录里缺了哪几个 generation”是本地可确定的事实。`doctor` 的 `turns.generations` 检查和 `status` 的 `recorder.generationGaps`（只给总数）报告它：

- `quarantined`：该 generation 在隔离索引里，状态被保存下来了。
- `turn_state_present`：该 generation 的运行时目录还在，但没有提交记录——开始了，没走到记录。
- `no_local_trace`：本地什么都没有。可能是从未开始，也可能是状态已被清理；这一项**不判断**是哪一种。

它只说本地能看见的：不推断上传端或消费端收到了什么，也不因为缺口就声称丢失。每个 session 最多列 10 个缺口、总共最多列 20 个 session，`more` 给出被省略的数量；其余只计数。诊断本身不改状态（不 reconcile 隔离项、不写 health），最多顺带重建派生的 `records-summary.json` 缓存。

## 被顶替的轮次两次收尾都失败：隔离保存与清理

新一轮开始时，还没收尾的旧轮先按正常路径收尾；读不到证据时退到只用生命周期证据封箱。**两次都失败**时旧轮不能消失：`beginOpenTurn` 随后会覆盖 `open.json`，所以状态在覆盖之前被发布成隔离项。

- 位置与会话事实源一致：`.scry/runtime/<provider>/<session>/turns/<补零 generation>/pending-open.json`，索引在 `.scry/quarantine-index/<provider>/<session>.json`。原因码固定为 `superseded_seal_failed`。
- 新一轮照常开始。旧轮失败既不阻塞新一轮，也不写入任何记录。
- **谁再试**：`scry recorder recover` 每轮对每个会话调用同一段清扫逻辑。隔离项满 24 小时（`MANAGED_QUARANTINE_EXPIRY_MS`）、且该会话当前没有其它 open 轮次时，用它自己保留的生命周期证据封箱：`status: interrupted`，`termination.reason: expired`，`diff` 标 `unavailable` 且 `reasonCodes: ["superseded_seal_failed"]`。同会话还有 open 轮次时只记 pending，不抢先封箱。
- **谁清理**：封箱时写 `sealedAt`；再满 24 小时后由同一段清扫删除该轮次目录（`clearRuntimeTurn`）。清理前不会重跑原来的收尾逻辑——原始证据已经失败过一次，重试的是“用剩下的证据封箱”，不是假装证据回来了。
- **可见性**：`scry doctor` 的 `turns.quarantined` 检查按原因码列出计数，`scry status` 的 `recorder.quarantinedTurns` 给出同一张表；两者都不依赖日志。隔离项也计入 `pendingCount`，所以 pending 不会把它藏起来。
- 隔离项不是投递候选，上传器不会取走它；不要手工删 `pending-open.json`，否则这条轮次就真的没有副本了。

## 首轮 Diff 的 `partial`（`baseline_after_turn_start`）证据规则

会话认领路径（如 `always-dir` 首问重放）默认会给本轮 `diff` 标上 `partial` + `baseline_after_turn_start`。只有同时满足以下四项证据，收尾时才去掉该 `partial` 标记：

1. **原始开场是 `UserPromptSubmit`**：`open.json` 的 `openingEvent` 为 `UserPromptSubmit`（中途 `CaptureStart` 不适用，也不因为转录已落盘就改写）。
2. **会话转录的第一轮**：从文件起点无截断解析，本轮之前不存在任何更早的用户轮次。
3. **每个仓库都有快照完成时间**：`open.captures` 中每个仓库在 Git 基线快照完成后写入 `baselineCompletedAt`，任一仓库缺失则保留 `partial`。
4. **转录完整且工具时间可证**：本轮转录身份匹配、`complete === true`（含子 agent 侧文件），本轮每一次工具调用都带有宿主写入的原始时间戳（Qoder 取 `assistant` 外层行 `row.timestamp`，Codex 取 `response_item` 外层行 `row.timestamp`；解析缺字段回退的当前时间不采信），且最早一次不早于所有仓库的 `baselineCompletedAt`（本轮无工具调用也算满足）。

此外，即使某轮未带认领 `baselineAt` 且最终 `diff` 为空，只要存在宿主原始工具时间戳且最早一次工具调用严格早于仓库 `baselineCompletedAt`，仍降级为 `partial`（`baseline_after_turn_start`）；若时间不明且 `diff` 为空则保持现有行为。Qoder 与 Codex 已实测适用；Claude Code 共用解析实现，但当前未对真实 Claude Code 会话实测。

已知局限：若一轮中途才首次改到另一个仓库，该仓库的快照完成时间必然晚于本轮最早的工具调用，因此仍不满足去掉 `partial` 的条件，会继续标 `partial`；这是有意保持保守，不是缺陷。

## 宿主版本号（`provider.version`）

recorder 只从已经在读的宿主会话文件提取可选字段 `provider.version`，不为此启动 `--version` 子进程；读不到时省略该字段，不猜测。

- **Codex**：从 rollout 首行 `session_meta` 的 `payload.cli_version` 读取（第 2 轮起 `startOffset > 0` 时做一次有界首行读取）。
- **Qoder / Claude Code**：从本轮转录外层行（`user` / `assistant`）的 `version` 字段读取。Qoder 已基于真实转录结构核对；Claude Code 共用解析实现，当前未对真实 Claude Code 会话实测。

## 会话结束（SessionEnd）

收到 `SessionEnd`、`session.end`、`session_end`、`session.exited`、`process.exit` 时，当前 open turn 立即定界。通常记录为 `interrupted`（`reason: session_end`），**不会**仅因为会话结束而被当成完成。Qoder 已经持久化的本轮取消 Stop 由 SessionEnd 确认时，保留该 Stop 的 `interrupted` 结论和 `provider_terminal` 边界。

- Hook 只做两件事：写入生命周期事件、把终止时间与结论固定到 `open.json`，然后返回 `pending`。transcript 解析与 Git diff 由 daemon/`scry recorder recover` 在后台完成（daemon 在每次请求后重置为 1s 轮询）。结束时间已先固定，所以推迟聚合不会拉长时长；Hook 被杀也只是留下一个 closing turn，仍可恢复。
- 重复 SessionEnd 幂等：未完成时反复返回 `pending` 而不改写边界，已提交后返回 `duplicate`。普通采集、managed 与 journal recovery 共用同一套语义。
- `scry init` 为 **Claude 和 Qoder** 注册 `SessionEnd`，timeout **3 秒**（`Stop` 仍为 15 秒）。Claude SDK 的 `HOOK_EVENTS` 包含该事件；Qoder CLI **1.1.81** 已实测项目 hook 在原生 `/quit` 时执行，未发起模型轮次的会话也会触发。Qoder 更早版本未验证，不承诺支持。**Codex 没有经过核实的会话结束 Hook，OpenCode 没有这类事件**，因此不注册，也不假装 parity。升级 CLI 后，已有独立 CLI 工作区需运行 `scry init` 或 `scry integrations repair --yes` 更新接入；由 uploader 管理的工作区通过其初始化流程更新，避免覆盖上传桥接。
- Qoder 的 Esc 只取消请求，不等于退出会话。若取消发生在 UserPromptSubmit hook 中，可能没有匹配的 transcript；后续实际退出时的 SessionEnd 可为已打开的轮次提供结束边界。已明确标记 `interrupted` 的 deferred Stop 可由 SessionEnd 确认，并保留原 Stop 的边界；身份不明的 `completed` Stop 不能靠 SessionEnd 变成当前轮的完成证据，会先撤销再按普通 SessionEnd 处理。此时只保存可归属的 hook 证据，缺失的正文、用量保持 unavailable；transcript 身份不匹配时 Git baseline 也不继续结算，`diff` 标记 unavailable，避免归入退出后的修改。已有匹配的 transcript 仍走原有聚合路径。普通 Stop 仍等待身份匹配。没有任何终态证据时仍保持 open，不伪造完成或中断记录。
- 外部已有自己的 SessionEnd Hook（例如其他平台封装）时，也可以不让 Scry 注册，直接转发：`scry recorder hook --provider claude --event SessionEnd --workspace "$PWD" --stdin --quiet`。

> ⚠️ **Connection reset 不会触发 SessionEnd。** 连接断开但会话仍在时，靠的是上一节“不再借用下一次输入时间”；SessionEnd 只能让真正结束的会话更早收口。

没有终态事件且回复未结束的 `open` 轮次**不会**因静默满 24 小时而被自动收敛为 `interrupted`：默认 `scry recorder recover` 与后台巡检不会在仅凭静默时长的情况下关闭仍处于 `open` 的轮次；只有当回复已结束且静默满 30 分钟，或执行 `scry recorder recover --expire-open` 并证明记录的宿主进程链全部退出时才会收尾（详见上节“没有终态事件的开放轮次如何收尾”）。`24 小时`（`OPEN_TURN_EXPIRY_MS`）只用于 `scry doctor` 列出超长静默的 `open` 轮次，以及下文 `closing` 轮次的过期窗口。

```bash
scry doctor                              # 退出 5，turns.stale 报出数量、静默时长与宿主状态
scry recorder recover --expire-open      # 仅在静默满 30 分钟且已证宿主全部退出时收尾
```

按 `--expire-open` 收敛后的记录：`status` 为 `interrupted`，已观测的证据段降级 `partial` 并说明原因，未观测的段保持 `unavailable`。`diff` 段固定 `unavailable` —— 基线可能是很久以前的，发布它等于把之后所有改动（包括别的轮次的工作）算到这一轮头上。

### 结束事件到了却写不出记录

另一种卡法：结束事件**已经到达**（轮次进入 `closing`），但写最终记录时在 transcript 里找不到这一轮 —— Provider 已经把它轮转掉了。这种轮次原本会无限期停在 `closing`，每次 recovery 重试、每次都失败。

超过 24 小时窗口（`OPEN_TURN_EXPIRY_MS`，以 recorder **最后一次写状态**的时间计，不用 Provider 给的时间戳，避免时钟偏移触发破坏性判定）后不再重试：

| | `status` | 正文 | `diff` |
|---|---|---|---|
| 结束事件从未到达（`--expire-open` 且已证宿主退出） | `interrupted` | 已有证据 / `unavailable` | `unavailable` |
| **结束事件到了但正文已丢（`closing` 超 24h）** | **`completed`** | `unavailable` | `unavailable` |

`completed` 是诚实的：终态确实观测到了（这才是它进 `closing` 的原因），丢的只是内容，所以降级的是证据而不是生命周期结论。

未收尾的 `open` 轮次、卡住的 `closing` 轮次和 `pending-open.json` 隔离项都会让 `recorderHasOpenTurn` 持续为真，从而挡住 daemon 的 30 分钟空闲退出（`open` 轮次没有 24 小时自动上限，在收尾前会一直保活后台进程）。升级切换不应等待空闲退出，而是通过版本交接优雅排空并替换。

`scry recorder stop` 的返回值是三态，不是布尔：`stopped`（记录里的 pid 已确认退出）、`not_running`（既没有应答的 daemon，也没有存活的 pid）、`unknown`（daemon 应答了停止，但 pid 读不到或仍存活——不能当作已停止）。CLI 打印 `{ stopped: outcome === 'stopped', outcome }`；退出码不变。版本交接不依赖这个返回值，它在停止之后另外等待 socket 释放，仍不释放就报错，所以 `unknown` 不会让交接以为旧 daemon 已经退出。
