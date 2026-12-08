# W28 · 按 t3code `ca5da011` 对齐 Orchestration V2（Claude 相关项除外，三路并行）

目标：把 [V2-baseline-ca5da011.md](../../V2-baseline-ca5da011.md) 里除 Claude 外的全部缺口做完。分三个执行方并行：W28-A、W28-B、W28-C。每个执行方都做到全量验收通过、推送、开 PR 后结束；不合并。

## 共同约定

- **起点**
  - 如果 #275（exec/W25）已合入 main，从最新 `origin/main` 建分支；否则从 `origin/exec/W25` 建，PR 的 base 选 `exec/W25`，#275 合入后改成 main，并用 merge 跟上。
  - 本地分支和远端分支都叫 `exec/W28-A`、`exec/W28-B`、`exec/W28-C`，各开各的 worktree（见 [README §1a](../README.md)）。
  - 不 rebase、不 force push、不改写历史。
- **基准**
  - t3code `ca5da0111d056d7926e6990dd1f8113f8090c848`，克隆到 worktree 之外，只读，不拷代码。
  - 判断「是否对齐」只看这个版本。
  - 依据是 `V2-baseline-ca5da011.md` 的复核表和 G1–G7。里面的行号指 exec/W25 `ceefc58`，动手前先核对。
- **不做**
  - Claude 相关：Claude 常驻会话、Claude 原生插话、C3(c) Claude 停止后台任务、C5 空闲压缩（`idle-compaction.ts` 保持原样）。
  - P6 委派、durable workflows、typed result。
  - 差异清单「不做」和「以后再说」里的项。
- **报告**
  - 写到 `handoff/reports/W28-A.md`（B、C 同理），第一行是状态。
  - 每项写：改了什么、提交 SHA、测试名、负向对照（去掉修复时哪条测试会红）、验证层级（接口级 / 进程内集成 / 真实 Provider）。
  - 没做成的写「受阻」并附证据。
  - 证据放在 `~/.local/state/scry-handoff-evidence/W28-A/`（B、C 同理）。
- **小步推送**：每完成一项推一次，方便另外两路尽早合并到对方的改动。

## 交界与热点文件

- **数据库迁移**
  - `schema.ts` 的版本号三路都可能要加。
  - 加迁移前先 `git fetch` 另外两条分支，看对方是否已经占了下一个号。
  - 合并时撞号，后合入的一方改号，并重跑迁移测试。
- **`provider-session-records.ts` 归 B**
  - C 做 G6 时需要校正交接游标：在 B 的文件里只加一个函数，或者先在自己的文件里实现、等 B 合入后再搬。
  - 推送前先合并 B 的最新提交。
- **`projection.ts`、`orchestrator*.ts` 归 A**
  - B、C 需要新事件时，改动尽量小，单独放在新函数里。
- **IPC 矩阵**
  - `scripts/daemon-ipc-ops.json` 一律用 `node scripts/daemon-ipc-matrix.mjs --write` 重新生成。
  - 合并冲突时不要手改，在合并后的代码上重新生成。
- **文档归核验方**
  - `V2-alignment.md` 的状态表和 §0 由核验方在三路合入后统一更新，执行方只写自己的报告。
  - 例外：B 改 `F-incremental-handoff.md` 里的表名和函数名。
- **测量互斥**
  - 真实 Provider 运行、全量测试、打包都按 README §1a 的 `MEASURING` 文件错开。
  - 读代码、写代码、跑单个测试文件不受限制。

## W28-A · 编排核心

1. **G2 插话**
   - `accepted` 不再直接取消排队项。Provider 确认读到之前，排队项保持「插话待确认」。
   - 这一轮结束时仍没读到，就按原位置退回队列并正常派发（参照 `f69b3a27a`、`90f0bac19`）。
   - 各 Provider 用什么信号判断「已读到」，写进报告。拿不到信号的按「未读」处理：宁可多发一次，也不丢。
   - Provider 侧发信号的改动尽量小，和 B 协调。
   - 测试：读到就消费；没读到按原位置补发；补发只发一次。
2. **G3 停止**
   - 目标已到终态时，停止命令成功，且不产生新事件。
   - 被接受的停止让运行记为 `interrupted`，不记 completed。
3. **B3**
   - 三处拿原生 id 当 sessionKey 的路径，改为分配 App 自己的 key；已有数据不迁移。
   - 测试：原生 id 不会被当作 App key。
4. **B1**
   - 去掉台账回退，以及未开编排时扫描台账的路径。如果仍有用户可能处在未开编排的状态，先写进「需要维护者决定」，不要直接删。
   - `dispatchablePendingRunIds` 要么接进生产，要么删除。
   - `run.start` 等 Provider 接受启动（或明确失败）后才判成功。
   - `host-process-orchestration-r2-queued-restart`（SIGKILL 后恰好执行一次）和 p4-2 恢复测试必须保持通过，断言不放宽。
5. **B2**
   - 周期清理也要执行正文擦除队列。
   - 墓碑查询不再回退 `orch_event`。
   - 目录撤回不依赖流的第一条事件。
6. **D2**：「中断后重启」这条插话回退路径，改为经 `dispatchMessage` 的 `restart` 模式。
7. **D4**
   - 重命名、置顶、取消置顶、归档、恢复：先由 decide 产生事件，再由事件驱动写 catalog 文件，不再先写文件。
   - 新增 `session.delete` 命令，替代直接写墓碑。
   - `session-metadata-pending.json` 只留给旧数据迁移，之后不再写入。
8. **D3**：补一条「谱系与 catalog 文件一致」的测试。
9. **真实 Provider**：用 Codex 和 Qoder 各验证一次 G2 插话被读到。

## W28-B · Provider 会话层

1. **G1 会话记录**
   - 同一个 key 重新打开时，清掉 `released_at` 和 `release_reason`，写入新的原生 id。
   - 每次打开分配 generation，释放只能作用于同一 generation（参照 `6636f3482`）。
   - 测试：释放后复用，显示为活跃；晚到的旧释放不影响新会话。
2. **C1 统一管理**
   - Codex、Pi（全部配置）、OpenCode、Qoder、Antigravity 统一由一个会话管理承载：扩展 `provider-sessions/session-host.ts`，或参照 t3 `ProviderSessionManager` 新建。复用、释放和记录走同一条路径。
   - Codex 不再每轮 `thread/resume`，会话还活着时直接复用。
3. **G4 参数对齐**
   - 能续接的会话空闲 2 分钟释放，不能续接的 30 分钟。
   - 后台保留 4 小时，从最后一次 Provider 活动算起。
   - 后台工作随进程一起结束，或 agent 起了监听端口的服务时，不受 4 小时限制。
   - 空闲会话从共享会话上解绑。
   - **去掉全局会话上限和按最久未用淘汰**，与 t3 一致。
4. **能力表**
   - 生产分支改为读 `session-capabilities.ts`，替代散落的 `providerId === …` 判断。
   - 没人读的字段删掉。
5. **G5 和 C3(b)**
   - Provider 进程退出或会话释放、杀掉后台工作时，给所属会话写一条提示，复用 `restart-background-note` 的写法与确定性命令 id。
   - 除 Pi、Qoder 外，其余 Provider 有后台任务机制的接上唤醒；没有的在能力表里声明。
6. **C4 续接失败自动回退**
   - 与 t3 `ProviderTurnStartService` 的 `provider_resume_fallback` 对齐：原生续接失败时自动新开原生会话，用 F 的增量交接注入上下文。
   - 记录一条 `provider_resume_fallback` 事件，写明覆盖范围；对话里显示「已用新会话继续」。
   - **去掉预览加 `confirmFresh` 的确认步骤**。用户消息只发一次。
7. **A2**
   - 规则按会话绑定（sessionKey）存，删除会话时清理。
   - 确认只有一个进程写这个文件；不止一个时加锁，或改存数据库。
8. **文档**：改正 `F-incremental-handoff.md` 里的表名和函数名（`orch_handoff_cursor`、`recordHandoffSynced`）。
9. **真实 Provider**：用 Codex 和 Qoder 各跑一遍，在临时 HOME 和临时 Git 工作区里。
   - 第二轮复用同一进程；冷启动前后都要记录。
   - 空闲 2 分钟后释放，再发消息能续接。
   - 人为让续接失败（例如删掉原生会话文件的副本），确认自动回退且上下文还在。

## W28-C · 会话视图与远程

1. **D1 桌面远程**
   - 会话忙时，发送用 `mode: 'queue'` 进宿主队列。
   - `RemotePromptQueueStore` 不再作为权威，只保留未发出的草稿。
   - 远程端看到的队列和 Mac 是同一份；操作能力与 iPhone 一致，或明确只读。
2. **D5 和 G6**
   - 对支持原生分叉边界的 Provider，加「从这里倒回对话」；倒回后作废被丢弃那一轮的排队项和任务。不支持的 Provider 在能力表里声明，界面不显示。
   - 倒回和文件回滚之后都要校正 `orch_handoff_cursor`，不能把已丢弃的轮次算作已同步。
3. **D6 和 G7 分页**
   - 参数改为基准值：
     - 第一页：10 用户轮 / 75 条 / 每轮 500 条 / 1 MiB；
     - 更早的页：40 用户轮 / 150 条 / 每轮 1000 条 / 原始 300 轮 / 2 MiB。
   - 保证能翻到最后一条用户消息。
   - firstPage 和 `d6:` 游标互通。
   - Mac、桌面远程、iPhone 都要改；`swift test` 加用例。
4. **真实 Provider**：用 Codex 验证一次「倒回对话」后续聊正确。

## 规则

- 测试只用临时 HOME、临时 userData、临时工作区。不碰真实 `~/.scry`、真实工作区的 `.scry`、`com.scry.daemon`、日常 App 和 `/Applications`。
- 不用 `--no-sandbox`，不用 `pkill`/`killall`，不注入按键。
- 不放宽门限、预算、断言、超时、棘轮，不跳过测试。失败最多重跑一次；「不稳定」不算根因，要写出真实原因。
- 每个行为修复先写会失败的测试再修，报告里写负向对照。
- 单文件小于 20,000 字节，已有文件不豁免。看 `node scripts/check-staged-file-size.mjs` 自己的退出码，不要接 `| head`。
- `node scripts/main-import-boundary.mjs --strict` 的可达模块数不能增加。
- 代码、注释、文档、PR 里不写模型名称。
- 改协议、权限或审批语义，或超出本单范围时，写进「需要维护者决定」，其余项照常继续。
- 不发布 npm 包，不动 dist-tag；不合并，不 approve。
- 做完后另起一个只读子 agent 做独立评审：先读报告里的声明，再对照代码和 t3 基准核，只报阻塞项；阻塞项修完再复验。

## 全量验收（每路在自己的最终 SHA 上跑，写进报告）

- `npm run typecheck`
- `node scripts/main-import-boundary.mjs --strict`
- IPC 矩阵测试
- 全量 vitest
- `npm run test:shell`
- `npm run design:audit`
- 开发版三分片：`node scripts/electron-security-smoke.mjs --dev`、`--dev-files-only`、`--dev-steer-only`
- 重新打包后 `npm run smoke:electron`：先 electron-rebuild，跑完后 `npm rebuild better-sqlite3 node-pty` 再跑 vitest
- `swift test --package-path experiments/remote-g0/swift` 和 `xcodebuild -scheme ScryRemote -sdk iphonesimulator build`

全部通过后推送自己的分支，开 PR。正文用模板：问题 / 改动与范围 / 方向批准与风险边界 / 验证 / Agent 使用。不合并，等维护者。

## 集成检查（最后完成的一路做）

看另外两份报告的第一行。两份都已是「待核验」时：
1. 在本地临时分支上 merge 三条分支，不推送；
2. 解决冲突（迁移撞号、IPC 矩阵重新生成），跑一遍全量验收；
3. 把冲突的处理方式和验收结果写进自己报告的「集成检查」一节。

如果集成检查发现另一路的问题，只写进报告，不改对方的分支。
