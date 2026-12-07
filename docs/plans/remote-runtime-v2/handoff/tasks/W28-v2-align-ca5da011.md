# W28 · 按 t3code `ca5da011` 对齐 Orchestration V2（Claude 相关项除外）

目标：把 [V2-baseline-ca5da011.md](../../V2-baseline-ca5da011.md) 里除 Claude 外的全部缺口做完，全量验收通过，推送并开 PR 后结束；不合并。

## 起点与产出

- 如果 #275（exec/W25）已合入 main，从最新 `origin/main` 建本地分支 `exec/W28`；否则从 `origin/exec/W25` 建，之后 #275 合入时用 merge 跟上 main。推送同名远端分支。不 rebase、不 force push、不改写历史。
- 基准：t3code `ca5da0111d056d7926e6990dd1f8113f8090c848`。克隆到 worktree 之外，只读，不拷代码。判断「是否对齐」只看这个版本，不追更新的提交。
- 依据：`V2-baseline-ca5da011.md` 的复核表和 G1–G7（行号指 exec/W25 `ceefc58`，先核对再改）。
- 报告写到 `handoff/reports/W28.md`，第一行是状态。每项写：改了什么、提交 SHA、测试名、负向对照（去掉修复时哪条测试会红）、验证层级（接口级 / 进程内集成 / 真实 Provider）。没做成的写「受阻」并附证据。

## 不做

Claude 常驻会话、Claude 原生插话、C3(c) Claude 停止后台任务、C5 空闲压缩（`idle-compaction.ts` 保持原样）；P6 委派；durable workflows、typed result；差异清单「不做」和「以后再说」里的项。

## 要做的事（按顺序，每组做完推一次）

### 第一组：正确性小修

1. G1 会话记录：同一 key 重新打开时清掉 `released_at` 和 `release_reason`，写入新的原生 id；每次打开分配 generation，释放只能作用于同一 generation（参照 t3 `6636f3482` 的 `onlyIf`）。测试：释放后复用显示为活跃；晚到的旧释放不影响新会话。
2. G2 插话：`accepted` 不再直接取消排队项。Provider 确认读到之前，排队项保持「插话待确认」；这一轮结束仍没读到时，按原位置退回队列并正常派发（参照 `f69b3a27a`、`90f0bac19`）。各 Provider 用什么信号判断「已读到」写进报告；拿不到信号的 Provider 按「未读」处理，宁可多发一次也不丢。测试覆盖：读到即消费；没读到按原位置补发；补发只发一次。
3. G3 停止：目标已到终态时，停止命令成功且不产生新事件；被接受的停止让运行记为 `interrupted`，不记 completed。
4. B3：三处拿原生 id 当 sessionKey 的路径改为分配 App 自己的 key，已有数据不迁移；加测试：原生 id 与 App key 不会相同。
5. A2：规则按会话绑定（sessionKey）存，删除会话时清理；确认只有一个进程写这个文件，否则加锁或改存数据库。

### 第二组：Provider 会话层（C1、G4、G5、C4）

6. Codex、Pi（全部配置）、OpenCode、Qoder、Antigravity 统一由一个会话管理承载（扩展现有 `provider-sessions/session-host.ts`，或参照 t3 `ProviderSessionManager` 新建一个）。复用、释放和记录走同一条路径。Codex 不再每轮 `thread/resume`，会话还活着时直接复用。
7. G4 参数对齐：能续接的会话空闲 2 分钟释放，不能续接的 30 分钟；后台保留 4 小时，从最后一次 Provider 活动算起；后台工作随进程一起结束，或 agent 起了监听端口的服务时，不受 4 小时限制；有后台工作的会话不参与全局上限淘汰。全局上限保留（有意差异）。
8. 能力表：生产分支改为读 `session-capabilities.ts`，替代散落的 `providerId === …` 判断；没人读的字段删掉。
9. G5 和 C3(b)：Provider 进程退出或会话释放、杀掉后台工作时，给所属会话写一条提示，复用 `restart-background-note` 的写法与确定性命令 id。除 Pi、Qoder 外，其余 Provider 有后台任务机制的接上唤醒；没有的在能力表里声明。
10. C4 续接失败自动回退：原生续接失败时，自动新开原生会话，用 F 的增量交接注入上下文；记录一条 `provider_resume_fallback` 事件，写明覆盖范围；在对话里显示「已用新会话继续」。不再要求预览加 `confirmFresh`。用户消息只发一次。

### 第三组：会话模型（D1、D2、D4、D5、D6、G6、G7、B1、B2）

11. D1：桌面远程发送时，会话忙就用 `mode: 'queue'` 进宿主队列；`RemotePromptQueueStore` 不再作为权威，只保留未发出的草稿。远程端看到的队列和 Mac 是同一份；操作能力与 iPhone 一致，或明确只读。
12. D2：「中断后重启」这条插话回退路径改经 `dispatchMessage` 的 `restart` 模式。
13. D4：重命名、置顶、取消置顶、归档、恢复都先 decide 产生事件，catalog 文件由事件驱动写入，不再先写文件；新增 `session.delete` 命令，替代直接写墓碑；`session-metadata-pending.json` 只保留给旧数据迁移，之后不再写入。
14. D5 和 G6：对支持原生分叉边界的 Provider，加「从这里倒回对话」，倒回后作废被丢弃那一轮的排队项和任务；不支持的在能力表里声明，界面不显示。倒回和文件回滚之后都要校正 `orch_handoff_cursor`，不能把已丢弃的轮次算作已同步。
15. D6 和 G7：分页参数改为基准值（第一页 10 用户轮 / 75 条 / 每轮 500 条 / 1 MiB；更早的页 40 用户轮 / 150 条 / 每轮 1000 条 / 原始 300 轮 / 2 MiB），保证能翻到最后一条用户消息；firstPage 和 `d6:` 游标互通。Mac、桌面远程、iPhone 都改；`swift test` 加用例。
16. B1：去掉台账回退和未开编排时的台账扫描路径；如果仍有用户可能处在未开编排的状态，先写进报告问维护者，不要直接删。`dispatchablePendingRunIds` 要么接进生产，要么删除。`run.start` 等 Provider 接受启动（或明确失败）后才判成功。`host-process-orchestration-r2-queued-restart`（SIGKILL 后恰好执行一次）和 p4-2 恢复测试必须保持通过，断言不放宽。
17. B2：周期清理同时执行正文擦除队列；墓碑查询不再回退 `orch_event`；目录撤回不依赖流的第一条事件。
18. D3：补一条「谱系与 catalog 文件一致」的测试。

### 第四组：文档

19. `V2-alignment.md` 状态表逐项更新；§0 补进 `V2-baseline-ca5da011.md` §3 的四条有意差异；改正 `F-incremental-handoff.md` 里的表名和函数名；E 段改为引用 t3 代码（文档目录已删除）；`scripts/daemon-ipc-ops.json` 与 IPC 矩阵用 `node scripts/daemon-ipc-matrix.mjs --write` 重新生成。

## 真实 Provider 验证

在临时 HOME 和临时 Git 工作区里，用 Codex 和 Qoder 各跑一遍：
- 第二轮复用同一进程，冷启动前后都要记录；
- 插话被读到；
- 空闲 2 分钟后释放，再发消息能续接；
- 续接失败时自动回退。

配额或登录不允许时记「受阻」。Claude 标 not-run。

## 规则

- 测试只用临时 HOME、临时 userData、临时工作区；不碰真实 `~/.scry`、真实工作区的 `.scry`、`com.scry.daemon` 和日常 App。
- 不用 `--no-sandbox`，不用 `pkill`/`killall`。
- 不放宽门限、预算、断言、超时、棘轮；不跳过测试。失败最多重跑一次；「不稳定」不算根因，要写出真实原因。
- 每个行为修复先写会失败的测试，再修；报告里写负向对照。
- 单文件小于 20,000 字节，已有文件不豁免；看 `node scripts/check-staged-file-size.mjs` 自己的退出码，不要接 `| head`。
- `node scripts/main-import-boundary.mjs --strict` 的可达模块数不能增加。
- 改协议、权限或审批语义，或超出本单范围时，停下写进「需要维护者决定」，其他项照常继续。
- 不发布 npm 包，不动 dist-tag；不合并，不 approve。
- 做完后另起一个只读子 agent 做独立评审：先读报告的声明，再对着代码和 t3 基准核，只报阻塞项；阻塞项修完再复验。

## 全量验收（在最终受测 SHA 上跑，写进报告）

- `npm run typecheck`
- `node scripts/main-import-boundary.mjs --strict`
- IPC 矩阵测试
- 全量 vitest
- `npm run test:shell`
- `npm run design:audit`
- 开发版三分片：`node scripts/electron-security-smoke.mjs --dev`、`--dev-files-only`、`--dev-steer-only`
- 重新打包后 `npm run smoke:electron`：先 electron-rebuild，跑完后 `npm rebuild better-sqlite3 node-pty` 再跑 vitest
- `swift test --package-path experiments/remote-g0/swift` 和 `xcodebuild -scheme ScryRemote -sdk iphonesimulator build`

全部通过后推送 `exec/W28`，开 PR（正文用仓库模板：问题 / 改动与范围 / 方向批准与风险边界 / 验证 / Agent 使用，列出每项状态和验收结果），不合并，等维护者。
