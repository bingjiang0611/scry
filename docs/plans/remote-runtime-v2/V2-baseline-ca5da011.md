# Orchestration V2 对齐基准：t3code `ca5da011`

维护者 2026-12-07 决定：
- 对齐基准从 t3code `8cf97b5f` 换成 **`ca5da0111d056d7926e6990dd1f8113f8090c848`（2026-12-06）**。之后问「是否对齐」，一律以这个版本为准，不追 t3 更新的提交。
- Claude 相关项先不做：Claude 常驻会话、Claude 原生插话、C3(c) Claude 停止后台任务、C5 空闲压缩。其余全部对齐。执行任务单见 [W28](handoff/tasks/W28-v2-align-ca5da011.md)。维护者同日确认：去掉 Provider 会话全局上限；C4 续接失败按 t3 自动回退，去掉预览加确认。

参照路径：`apps/server/src/orchestration-v2/`、`apps/server/src/persistence/Migrations/`。t3 在 `780db269d` 删除了 `docs/orchestration-v2/`，以代码为准。

## 1. 2026-12-07 复核结果（Scry exec/W25 `ceefc58`）

| 项 | W25 文档写的 | 复核结论 | 缺口 |
|---|---|---|---|
| §0 有意差异 | — | 仍成立 | 需补几条（见 §3） |
| A1 锁死 | 完成 | 已对齐 | — |
| A2 本会话允许 | 完成 | 部分 | 规则按原生 id 存在 JSON 里，没按会话绑定存；删除会话时不清理（`clear()` 无生产调用） |
| A3 / A4 / A5 | 完成 | 已对齐 | 都只有接口级验证 |
| B1 派发只读 outbox | 完成 | 部分 | 旧行仍回退读台账（`remote-dispatcher.ts:139,281`）；未开编排时仍扫台账（`:211`）；`dispatchablePendingRunIds` 只有测试用；`run.start` 在发起后立刻成功，不等 Provider 接受（t3 等 `startRun` 返回） |
| B2 保留 | 完成 | 部分 | 正文擦除只在打开 sink 或删除会话时执行，周期清理不执行；墓碑查询回退 `orch_event`（`native-session-lookup.ts:36-49`）；目录撤回依赖流的第一条事件（`orchestration-catalog-scan.ts:208-213`） |
| B3 身份绑定 | 完成 | 部分 | 三处仍拿原生 id 当 sessionKey：`orchestrator-handlers.ts:288`、`authority-engine.ts:191`、`orchestration-side-chat-lineage.ts:31` |
| B4 回执增长 | 完成 | 基本对齐 | — |
| C1 ProviderSession | 不做 | 部分 | 通用宿主只接了 Antigravity；Codex 每轮 `thread/resume`；Pi 只有 Rotom 进池；没有统一管理；空闲与后台保留参数落后于基准（见 G4） |
| 能力表 | — | 大部分没人读 | 生产只读 `sessionPermissionRules` |
| C2 插话 | 完成 | 非 Claude 已对齐 | 插话被接受但没被读到会丢（G2） |
| C3(a) | 完成 | 已对齐（Pi、Qoder） | — |
| C3(b) 后台唤醒 | 完成 | 部分 | 会话释放或 Provider 进程退出时，后台任务丢失不提示（G5） |
| C4 恢复 | 不做 | 大部分已做 | 原生续接失败不自动走交接新开会话，仍要求预览加 `confirmFresh`（`conversation-send.ts:125`）；t3 发 `provider_resume_fallback` |
| D1 宿主队列 | 完成 | 部分 | 桌面远程仍用 renderer 本地队列（`RemoteChatExecution.tsx:147-172`，`remote-prompt-queue.ts`） |
| D2 派发模式 | 完成 | 部分 | `restart` 没有生产调用；`defer_start` 不做 |
| D3 谱系 | 完成 | 基本对齐 | 缺「谱系与文件一致」测试 |
| D4 元数据以事件为准 | 完成 | 部分 | 先写 catalog 文件再补事件（`session-lifecycle-metadata.ts:69-79`），文件仍是权威；没有 `session.delete` 命令 |
| D5 检查点 | 完成 | 部分 | 文件回滚已对齐；没有「倒回对话」；回滚后交接游标不校正（G6） |
| D6 详情分页 | 接口级 | 部分 | 每页 10 轮 / 256 KiB，和基准不同（G7）；firstPage 与 `d6:` 游标不互通 |
| E 文档 | 完成 | 基本对齐 | 引用的行号和 t3 文档目录已过时 |
| F 增量交接 | 接口级 | 部分（实现方式有意不同） | `F-incremental-handoff.md` 的表名和函数名过时（实际是 `orch_handoff_cursor`、`recordHandoffSynced`） |

## 2. 基准相对 `8cf97b5f` 新增、需要对齐的项（G）

| 项 | t3 提交 | 内容 | Scry 现状 |
|---|---|---|---|
| G1 | 6636f3482 | 打开会话带 generation，晚到的释放不能把替代它的新会话标成已停止 | 反向 bug：同一 key 重新打开时 `ON CONFLICT` 只更新 `last_used_at`，不清 `released_at`；新的 `native_session_id` 被 `IS NULL` 条件挡住（`provider-session-records.ts:17-40`） |
| G2 | f69b3a27a、90f0bac19 | 插话被接受、但这一轮在读到之前结束：按原排队位置补发，不丢 | `accepted` 直接取消排队项（`orchestrator-queue.ts:199-212`） |
| G3 | 5f43964b4、3f09ad912 | 强制停止时目标恰好结束：静默成功；被接受的停止记为 `interrupted`，不记 completed | 已到终态返回 `illegal_transition`（`orchestrator-stop.ts:23`） |
| G4 | #41174、#49083、#49438、#50037 | 能续接的会话空闲 2 分钟释放，不能续接的 30 分钟；后台保留 4 小时从最后一次 Provider 活动算起；随进程结束的后台工作和 agent 起的监听服务不受 4 小时限制；空闲线程从共享会话解绑；会话数没有全局上限 | 固定 20 分钟（钳在 15–30 分钟）；4 小时从后台任务出现算起，到点一律 `background_expired` 关进程；全局上限 8 个，满了淘汰最久未用的（`session-host.ts:44-46,68,117-122,261-267`） |
| G5 | 87707319c | Provider 进程退出或会话释放、杀掉后台工作时，通知所属会话 | 只在 daemon 停止时写（`host-process-dispose.ts:61`） |
| G6 | a22a4f9bb、a471ac123 | 回退后交接保留分叉继承的历史；「从这里编辑」作废被丢弃那一轮的任务和计划 | 回滚后 `orch_handoff_cursor` 不校正 |
| G7 | 0f624e48a | 第一页 10 用户轮 / 75 条 / 1 MiB；更早的页 40 用户轮 / 150 条 / 2 MiB / 原始轮数 300，保证能翻到最后一条用户消息 | 每页 10 轮 / 256 KiB |

不适用：durable workflows、typed result、子 agent 与委派（P6 暂停）、检查点与运行结束解耦（只有远程运行做检查点时才需要）、多仓库项目、MCP、fx、移动端功能，以及「不做」「以后再说」里的项。

## 3. 要补进 §0 的有意差异

- t3 迁移 133 会回写已存事件、剥掉图片字节；Scry 事件不可改写，保留期内必须可解码。
- t3 重启后会自动重发或继续（2313dfada、a50518181、47583f868）；Scry 不静默重发，只保留用户显式「继续」和用量限额续跑。
- 增量交接用存储游标（`orch_handoff_cursor`），t3 在交接时从目标 Provider 最后完成的一轮推算。效果等价，保留。

## 4. W28 完成后的状态（2026-12-09，核验方）

W28 三路都已合入 main：A [#286](https://github.com/bingjiang0611/scry/pull/286)（`1c3250b`）、B [#289](https://github.com/bingjiang0611/scry/pull/289)（`81eae4e`）、C [#287](https://github.com/bingjiang0611/scry/pull/287)（`b86043e`）。报告见 [W28-A](handoff/reports/W28-A.md)、[W28-B](handoff/reports/W28-B.md)、[W28-C](handoff/reports/W28-C.md)。

**结论：除 Claude 相关项外，已对齐 t3code `ca5da011`。** 下表只列 §1、§2 里有缺口的项；其余项在 §1 已是「已对齐」或「基本对齐」，W28 没有改变。

| 项 | 状态 | 做法 | 验证层级 |
|---|---|---|---|
| G1 会话 generation | 已对齐 | 重新打开清 `released_at`、写新原生 id；释放只作用于同一 generation（V19） | 进程内集成 |
| G2 插话未读补发 | 已对齐 | `accepted` 先挂「插话待确认」，这一轮结束仍未读到就按原位置退回队列，只补发一次 | 真实 Codex、Qoder |
| G3 停止 | 已对齐 | 终态目标静默成功、不写事件；被接受的停止记 `interrupted` | 进程内集成 |
| G4 空闲与后台保留 | 已对齐 | 2 分钟 / 30 分钟；4 小时从最后一次 Provider 活动算；随进程结束的后台工作与监听服务不受限；去掉全局上限与 LRU | 真实 Codex（2 分钟释放后续接） |
| G5 后台丢失提示 | 已对齐 | Provider 退出或会话释放时写提示，复用确定性命令 id | 进程内集成 |
| G6 倒回对话 | 已对齐 | Codex 原生 `thread/revert` 成功后再标记 `discarded_at`；作废之后的运行与排队项；校正交接游标（V22）。t3 也只有 Claude、Codex 实现 `rollbackThread` | 真实 Codex |
| G7 分页 | 已对齐 | 第一页 10 轮 / 75 条 / 每轮 500 / 1 MiB；更早 40 轮 / 150 条 / 每轮 1000 / 原始 300 轮 / 2 MiB；`d6:` 游标互通 | 接口级 + `swift test`；iPhone 真机未跑 |
| A2 本会话允许 | 已对齐 | 规则按 sessionKey 存，删除会话时清理，多进程写同一文件加锁；C4 回退换原生 id 后不带旧规则，与 t3 一致 | 进程内集成 |
| B1 派发 | 已对齐 | 去掉台账回退与未开编排时的扫描；`run.start` 等 Provider 接受后才成功 | 进程内集成 |
| B2 保留 | 已对齐 | 周期清理执行正文擦除；墓碑只读绑定表；目录撤回不依赖第一条事件 | 进程内集成 |
| B3 身份绑定 | 已对齐 | 三处改为分配 App key；一个对话可有多个原生 id（V21，`is_current` 指当前一个），旧 id 仍归原对话 | 进程内集成 |
| C1 统一会话管理 | 已对齐（Claude 除外） | Codex、Pi、OpenCode、Qoder、Antigravity 由 `ProviderSessionRegistry` 承载；Codex 不再每轮 `thread/resume` | 真实 Codex |
| 能力表 | 已对齐 | 生产分支读 `session-capabilities.ts`，没人读的字段已删 | 接口级 |
| C3(b) 后台唤醒 | 已对齐 | 除已在 C3(a) 处理的 Pi、Qoder 外，有后台任务机制的 Provider 接上唤醒，没有的在能力表里声明 | 进程内集成 |
| C4 续接失败回退 | 已对齐 | 原生续接失败自动新开会话，用增量交接注入上下文，记 `provider_resume_fallback`；去掉预览加 `confirmFresh` | 真实 Codex；Qoder 见下 |
| D1 宿主队列 | 已对齐 | 桌面远程忙时 `mode: 'queue'` 进宿主队列，本地只留草稿；远程队列只读 | 进程内集成 |
| D2 派发模式 | 已对齐 | 「中断后重启」经 `dispatchMessage` 的 `restart`；`defer_start` 不做 | 进程内集成 |
| D3 谱系 | 已对齐 | 补了「谱系与 catalog 文件一致」测试 | 接口级 |
| D4 元数据 | 已对齐 | 先由 decide 产生事件再写 catalog 文件；新增 `session.delete` | 进程内集成 |
| F 文档 | 已改 | `F-incremental-handoff.md` 的表名与函数名改为实际实现 | — |

**不做（维护者 2026-12-07）**：Claude 常驻会话、Claude 原生插话、C3(c) Claude 停止后台任务、C5 空闲压缩。

**未验证**：
- iPhone 真机的分页与只读队列（缺设备授权）。
- 真实 Qoder 的续接失败回退：Qoder 失败时只给退出码 42，没有可归因的文案，能力表记 `resumeFailureVerified: false`，只有 Codex 是 `true`。t3 没有 Qoder，维护者已接受。
- W28-C 第四轮的打包与 `smoke:electron`：SSH 会话拿不到钥匙串，`codesign` 失败。需在 GUI 会话的终端跑一次 `npm run pack:artifact`。
- 「不可续接 30 分钟」和「后台工作 4 小时」两条策略分支只有单测：现在六个 Provider 都声明可续接、后台工作都随进程结束，实际触发不到。

**后续**：
- ~~开发版冒烟 `--dev`、`--dev-steer-only` 在 main（`81eae4e`）上失败~~。[W29](handoff/reports/W29.md) 在 main `78c52d58` 上复核，含 `--dev-files-only` 的三片全部通过。
- steer 交接已对齐：按归档顺序拆分助手文字和已接受的追加输入，逐项计入预算、检索与增量覆盖。
- CI `packaged-electron` 分区在 main 上为红，不是必需检查。
- 会话注册表的 Provider 身份从 `string` 收紧为 `ProviderId`。

**维护者可再决定（现状不丢数据）**：
- 倒回后被丢弃的轮次保留为审计记录、所有读者跳过；t3 是从活跃线程移除。见 [V2-alignment §0](V2-alignment.md#0-保留的有意差异不改)。
- 只由 W28-C 旧提交 `694544b9` 打开过的库（`user_version = 20` 且已有 `discarded_at`）升不到 V22。只有执行方临时库会这样，main、全新安装和维护者实例都不受影响，不加兼容。
