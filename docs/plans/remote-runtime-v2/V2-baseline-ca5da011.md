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
