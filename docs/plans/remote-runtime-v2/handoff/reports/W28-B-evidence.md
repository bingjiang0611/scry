# W28-B · 验收与评审细节

`W28-B.md` 的附录：全量验收、评审与修复、三条分支集成检查的完整记录。
主报告保留结论与链接，这里保留每一步的命令口径、证据文件名与失败原因。

## 全量验收

等级：部分完成。验收脚本 `evidence/w28b-acceptance.sh`，逐步骤日志在 `evidence/acceptance/`。
提交 `96b310a6`。

| 步骤 | 结果 | 证据 |
|---|---|---|
| typecheck / import-boundary / ipc-matrix / ipc-matrix-test | 通过 | `acceptance/*.log` 与 `final-acceptance/*.log`（后者在最终 SHA `e189ff47` 上重跑），reachable=192 |
| vitest 全量 | 通过 | `acceptance/vitest-full.log` |
| test:shell / design:audit / build | 通过 | 同上 |
| electron-security-dev | 失败（环境） | `acceptance/electron-security-dev.log` |
| pack:artifact（原生模块 Electron 加载校验） | 失败（环境） | `acceptance/pack-and-check.log` |
| smoke:electron / packaged-app | 未跑 | 依赖上一步产物 |
| swift test | 通过 | `acceptance/swift-xcode.log`：117 个测试，0 失败 |
| xcodebuild（ScryRemoteG0 + ScryRemote） | 通过 | `acceptance/xcode.log`：两个工程 `BUILD SUCCEEDED`（第一次跑在仓库根目录、没有工程文件，报 66，已按 `.github/workflows/remote-g0.yml` 改成带 `-project apps/ios/...` 重跑） |

两个失败都不是本单代码造成的，依据：

1. `electron-security-dev` 报 `daemon_unavailable:daemon_ready_timeout`（daemon 子进程日志 0 字节）。同一步骤在父提交
   `410c4fa2` 上重跑报同一条错（`acceptance/base-410c4fa2-electron-security-dev.log`）→ 本机环境，不是本单回归。
2. `pack:artifact` 停在打包前的原生模块校验：`better_sqlite3.node` 在 Electron 里加载即 SIGKILL（137，手工复现同样被杀），
   `codesign -dvv` 显示 `Electron.app` 与 `.node` 都是 adhoc 签名、无 TeamIdentifier。这步只碰 `node_modules`。

最终 SHA `e189ff47` 上重跑（`final-sha/`）：typecheck、边界、IPC 矩阵、IPC 矩阵测试、`test:shell`、`design:audit`、`build` 全部通过；全量单测跑了三次，
**没有一次全绿**，但每次挂的用例都在本分支未改动的文件里，且单跑通过：

| 轮次 | 结果 | 挂的用例 |
|---|---|---|
| `job9` | 7100/7110 | `scripts/side-chat-window-control.test.ts` 超时 5 秒；单跑 2 个用例通过 |
| `job10` | 7098/7110 | 上述用例 + `workspace-choices`（真实 Git 分页）+ `host-process-orchestration-parity`，后两者单跑通过 |
| `job12` | 7100/7110 | 同一个 `side-chat-window-control` 超时；该文件本分支零改动，单跑通过 |

三次的负载是 15–18（12 核），起因是我自己留下的 `job1` 卡了 1 小时 17 分钟、占着一个核；按 PID 核对 cwd 后已清掉。
因此结论是「未取得最终 SHA 的全量绿」，不是「全量通过」。

代价：为跑 Electron 步骤执行过 `npx electron-rebuild`，之后已 `npm rebuild better-sqlite3 node-pty` 还原 Node ABI。

## 评审与修复

只读评审对 `origin/exec/W25..HEAD` 提了 2 个阻塞项、6 个主要问题、4 条备注。修复分两批：`96b310a6`（上一轮）与本轮提交。

| 评审项 | 实际情况 | 修复 | 负向对照 |
|---|---|---|---|
| BLOCKER A2 锁锁不住 | 锁是空文件，过期判断读内容当毫秒数，`Number('')===0` → 第一次重试就判过期 | 改读文件 mtime；测试用和生产一样的空文件建锁，另加旧 mtime 接管用例 | `negative-a2-lock-content.log` |
| BLOCKER C4 只对 Codex 生效 | 其余适配器在 `attempting()` 之后才碰原生会话，失败落在 `unknown`；更早的失败留着占位文本，而 `conversation-send` 只读 `not_sent` 的 reason | 结算接缝补齐：失败且回执仍是占位文本时，换成 Provider 原话（适配器已写的保留） | `negative-c4-settlement.log` |
| 主要：回执到结算没有测试 | 两半都是伪造的 | `run-settlement.test.ts` 两个用例走真实结算 + `getInputReceipt` | 同上 |
| 主要：真实 Provider 用例读不存在的字段 | `result.receipt` 不存在，永远 `undefined`，用例无法变红 | 改读 `handle.getInputReceipt()`，断言不是占位文本 | 用例现在依赖真实回执 |
| 主要：host 丢掉 `onBackgroundLost` | 构造只转发三个回调，Antigravity 的钩子接空 | 补上转发 | `negative-g5-host-forward.log` |
| 主要：残留 mock 方法 | `host-process-dispose.test.ts` 给 mock 加了真实类没有的方法 | 删除 | 类型检查 |
| 备注：锁忙时删会话报失败 | `clear` 在破坏性操作后 await，1 秒超时就抛 | 改 best effort，失败只告警，补用例 | `negative-a2-delete-busy.log` |

另两处口径已写进「逐项」：Claude 有后台工作但 `backgroundWake: false`（常驻会话与插话在本单「不做」清单，唤醒未接）；G5 提示走 `orch_meta` 交给 daemon 派发，桌面进程内直接跑同一会话读不到。

第二轮只读评审（对 `ac791c7e` + `f42bf0ec`）结论是「增量可合」，同时点出一个**分支级**阻塞：`src/shared/conversation.ts:272` 新增的一句 JSDoc 触发注释棘轮（`check-source-comments.mjs --base` 1 处违规，PR 的 `node` job 会跑）。这句已删；同一轮的三处小问题也一并修了：录音策略拒绝提交时的提前返回漏了结算（回执仍是占位文本）、锁忙时删会话的用例补上、真实 Provider 用例改为引用常量而不是复制占位文本。

评审指出、本轮**没有改**的两点，写进下面的「需要维护者决定」：会话注册表的 `provider` 仍是自由字符串（只有能力表用 `ProviderId` 收口）；30 分钟窗口与 4 小时上限目前只有单测在走（六个 Provider 都声明可续接、两个池都传 `endsWithProcess: true`），报告不再把它说成生产在跑。

## 集成检查（三条分支）

触发条件：另两份报告首行都是「待核验」。只在临时分支试合，**未推送**。基线 B=`f42bf0ec`、A=`beea6648`、C=`6c62bbe8`。

| 组合 | 结果 |
|---|---|
| B + A | 无冲突；合并后 typecheck 0 error |
| B + C | 1 处纯追加冲突：`ChatTurnAssistant.test.tsx` |
| A + C | `orchestrator.ts` 与 `ChatTurnAssistant.test.tsx` 都冲突 |

A 与 C 在 `orchestrator.ts` 上冲突，那属于 A 的领域，本单不做这个合并决策，所以「三条合并后跑全量」没完成，只做到 B+A 的合并与类型检查。

## 逐项细节

### G1 会话记录：复用清标记 + generation

改了什么：`provider-session-records.ts` 在同一个 key 重新打开时清掉 `released_at`/`release_reason`、
重置原生 id，并给每次打开分配递增的 `generation`；释放与原生 id 写入都带上打开时的 generation，
晚到的旧 generation 释放/上报被忽略，不会动新会话。`schema.ts` 的 `ORCHESTRATION_SCHEMA_VERSION`
18→19，`orch_provider_session` 增加 `generation` 列。

测试：`src/host-runtime/orchestration/provider-session-records.test.ts`
「G1: reopening a released key clears the released marker and the previous native id」
「G1: a release that names an older generation does not touch the newer open」
「G1: a native id reported by an older generation is ignored」。

负向对照：把清标记与 generation 判断退回旧实现后，上述用例失败（`negative-g1.log`，4 条红）。

验证层级：接口级（真实 sqlite 文件 + 临时 userData）。

### C1 统一会话管理 + Codex 不再每轮 resume

改了什么：新增 `src/host-runtime/provider-sessions/session-registry.ts`（`ProviderSessionRegistry`：
acquire/settle/release/adopt/alias/closeAll、generation、pinned 后台保留、idle 覆盖），
`session-host.ts` 变成它的异步门面。Codex（`codex-client-pool.ts`）、OpenCode（`opencode-server-pool.ts`）、
Qoder（`qoder-session-pool.ts`）、Pi（`pi-rpc.ts` 的 `RotomRpcPool`）全部走同一个 registry，
各自只保留「怎么开、怎么关进程」。Codex 的已加载线程状态从 client 移到池层
（`hasLoadedThread`/`noteLoadedThread`），第二回合直接复用，不再发 `thread/resume`；
进程死亡或关闭时 `forgetLoadedThreads`，下一次只 resume 一次。

测试：`session-registry.test.ts`（6 条）、`codex-session-reuse.test.ts`
「C1: starts the next turn on the loaded thread instead of resuming it again」
「C1: resumes the stored thread once after the process was replaced」。

负向对照：把 `loadedHere` 硬置 false 后，第一回合用例失败
（`expected [['thread/resume',…]] to deeply equal []`，`negative-codex-resume.log`）。

验证层级：接口级 + 真实 Provider（见下面「真实 Provider」）。

### G4 参数对齐

改了什么：`session-pool-policy.ts` 的 `sessionIdleWindowMs` 只有 2 分钟 / 30 分钟两档，没有上限；
registry 里 `SESSION_IDLE_RESUMABLE_MS`=2 分钟、`SESSION_IDLE_NO_RESUME_MS`=30 分钟、
`SESSION_BACKGROUND_HOLD_MS`=4 小时（从最后一次 Provider 活动算起）。
随进程结束的后台工作（含 agent 起的监听服务，它是 Provider 进程的子进程）通过
`ProviderBackgroundHold.endsWithProcess` 固定不被 4 小时回收；空闲会话从共享会话上解绑
（`#detachIdleAliases`）。**全局上限与按最久未用淘汰已删除**（`maxClients`/`maxServers`/`maxIdle` 全部移除）。

顺带修掉一个真实缺陷：Qoder 池用 `qoder_cli` 去查能力表，表里没有这个名字，
于是被判成「不能续接」，实际按 30 分钟释放。现在 `idleWindowFor` 与能力表访问器都要求 `ProviderId`，
表本身是 `Record<ProviderId, …>`，问不存在的名字编译不过。

测试：`session-registry.test.ts`「G4: a session that cannot resume keeps the thirty-minute window」
「G4: keeps process-bound work and unbinds the idle alias」；`qoder-session-pool.test.ts`
「G4: releases after the resumable idle window, not the no-resume one」；
`session-capabilities.test.ts` 断言表里只有 6 个已声明的 Provider。

负向对照：`qoderIdleWindowMs` 改回 `qoder_cli` 后该用例失败
（`expected 1800000 to be 120000`，`negative-g4-qoder-window.log`）。

验证层级：接口级 + 真实 Provider。

### 能力表接进生产

改了什么：`session-capabilities.ts` 只留 5 个有生产读者的字段（`nativeSteer`、`nativeResume`、
`sessionPermissionRules`、`backgroundWork`、`backgroundWake`），删掉没人读的
`onlineModelSwitch`/`permissionModeInLaunchFlags`/`persistentProcess`；生产分支的散落
`providerId === …` 改成 `providerSteersNatively`/`providerResumesSession`/
`providerHasBackgroundWork`/`providerWakesOnBackgroundWork`/`providerKeepsSessionRules`，
适配器统一经 `withSessionCapabilities` 拿到声明。

测试：`session-capabilities.test.ts`（每个字段一个读者断言）、`qoder-session-rules.test.ts`（A2 的业务后果）。

负向对照：能力表访问器去掉类型约束后，`session-capabilities.test.ts` 的「表里只有 6 个 Provider」
仍能独立拦住多余名字；Qoder 窗口那条见上。

验证层级：接口级。

### G5 后台丢失提示 + 其余 Provider 接唤醒

改了什么：registry 增加 `onBackgroundLost`，`noteBackgroundTasks` 从计数改为任务 id 列表，
释放原因（idle/error/shutdown/replaced/background expired）与任务 id 一起交给宿主；
新文件 `src/daemon/provider-background-loss-note.ts` 用确定性命令 id 写一条提示到所属会话
（复用 `restartBackgroundNoteKey` 一次性槽位，后写覆盖先写）。
唤醒只对能力表声明 `backgroundWork` 且 `backgroundWake` 的 Provider 接线（Pi、Qoder）；
Codex、OpenCode、Antigravity 声明没有或未接，界面不会假装会唤醒。

测试：`provider-background-loss-note.test.ts` 5 条、`session-registry.test.ts`
「G5: a release names the background tasks the session still owed」、`qoder-session-pool.test.ts`
「reports the children a released session still owed」。

负向对照：去掉 registry 的 `onBackgroundLost` 派发后 2 条红（`negative-g5-registry.log`）；
去掉池层的任务登记后 1 条红（`negative-g5-pool.log`）。

验证层级：接口级。

### C4 续接失败自动回退

**这是契约变更，不是新功能。** 上一版让「判定」去读失败文案（`error-classify.ts` 的关键词表），
文案一改行为就变。现在判定只读 Provider 给出的固定原因代码 `provider_resume_unavailable`：

- `src/main/providers/provider-resume-failure.ts`：代码常量、`ProviderResumeFailure`、
  只读代码的 `hasProviderResumeFailureCode`、把文案翻成代码的 `withResumeFailureCode`。
- 代码在**结算边界**产出一次：`run-settlement.ts` 只在「本轮是续接 + 失败」时调用
  `withResumeFailureCode`，分类仍由 `error-classify.ts` 这个唯一读文案的边界完成。
- `conversation-resume-fallback.ts` 要求「代码命中 + 分类为 resume + 回执为 `not_sent`」，
  只回退一次；`unknown` 永不重发。文案随 CLI 变不影响结果。

回退后绑定必须真的换到新会话。上一版没做到：`orch_binding.session_key` 有 `UNIQUE`，
投影用 `INSERT OR IGNORE`，新原生 id 被静默丢弃，于是绑定与游标都停在已死的身份上
（daemon 级用例先红，就是这个）。修在 `native-session-bindings.ts`：同一会话的新身份
**移动这一行**，并删掉死身份上的游标行（否则后续交接会以为旧会话已同步而跳过历史）。
`projection.ts`、`schema.ts`、`orchestrator*.ts` 未改。

能力表覆盖：能力表里 `nativeResume: true` 的六个 Provider（claude、qoder、codex、opencode、pi、
antigravity）都走同一条结算边界。`provider-resume-failure.test.ts` 逐 Provider 断言「只有文案时会加上代码」
与「别的失败不会被误标」。**但真实能否触发要看 CLI 给不给可归因的文案**，所以能力表新增
`resumeFailureVerified`：只有 Codex 的真实样本被识别成 resume（`true`）；Qoder 的真实失败是
`Qoder CLI process exited with code 42`，无文案可归因，其余四个没有真实样本，都记 `false`，
并在字段注释里写明后果——这些 Provider 的自动回退触发不了。

只读评审抓到一个真阻塞，已修（`f95fbee2`）：真实适配器会在失败时先写一条 `not_sent` 回执，
回执里只有它自己的原话；带代码的原因只进了结算的 `failureReason`。上一版判定读的是回执，
于是真实 Provider 永远拿不到代码、C4 在最该生效的路径上是死的。改成 `not_sent` 时优先读
`failureReason`。同一用例的夹具原先在回执里预埋代码，掩盖了这个缺口；现在夹具按真实形状写
（回执原话 + 带代码的 `failureReason`），撤掉修复即红（`round2/negative-control-review-1.log`）。

测试：`conversation-resume-fallback.test.ts` 5 条。**原来的「只按文案判定」用例没有删除，改成了反向断言**：
只有文案、没有代码时**不回退**（收紧，不是放松）。另加「同一失败换个说法判定不变」。
`provider-resume-failure.test.ts` 4 组（逐 Provider 正向、逐 Provider 反向、不重复叠加代码）。
`host-process-resume-fallback.test.ts` 从 daemon 真实入口跑通：失败 → 自动新开 → 只注入增量 →
游标前进 → 绑定换到新原生 id（一条投影行、一条游标行）。

负向对照：撤掉投影的换绑 → daemon 用例超时红（`round2/negative-control-projection.log`）；
只按文案判定 → 反向断言红。

验证层级：进程内集成（真实 ConversationStore、真实规划与结算，Provider runner 用假实现）+
daemon 真实入口（`smoke.ts` 的 `resume failure smoke` 夹具）。

### A2 规则按 sessionKey 存、删会话清理

改了什么：`SessionPermissionRuleStore` 的持久键改为 sessionKey（`scopedBy` 把原生 id 映射成
`providerSessionKey(provider, cwd, id, profile)`），同一个原生 id 换 Provider／cwd／profile 不再继承规则；
`deleteOneSession` 删除成功后清掉该 sessionKey 的规则（`deleteArchivedSessions` 逐条删除时同样生效）；
桌面进程与 daemon 宿主进程写同一个 userData 文件，所以每次 read-modify-write 都在同一把锁下重读，
不再用会丢掉对方写入的内存缓存。

测试：`session-permission-rules.test.ts` 8 条（其中「keeps rules another writer recorded while this
store held an older copy」「waits for the other writer and then records on top of what it wrote」
「takes over a stale lock instead of blocking」「scopes rules by the session key rather than by the raw
native id」）、`session-deletion-permission-rules.test.ts`「removes the rules of the deleted session and
keeps its neighbours」。

负向对照：去掉删除时的 `clear` → 该用例红（`negative-a2-clear.log`）；
让 `withLock` 直通 → 「waits for the other writer…」红（`negative-a2-lock.log`）。

验证层级：接口级（真实临时 userData 文件与真实 `deleteOneSession`，删除各 store 用替身）。

### F 文档：表名与函数名

改了什么：`F-incremental-handoff.md` 原先写游标在 `orch_provider_session.synced_through_ordinal`、
函数叫 `recordProviderSessionSynced`/`readProviderSessionSynced`；实际是 `orch_handoff_cursor`
（主键 `(provider, native_session_id)`），函数 `recordHandoffSynced`/`readHandoffSynced`，
且「没有行」而不是「NULL 值」才表示无游标。

验证层级：文档，对照 `schema.ts` V16 与 `provider-session-records.ts` 逐字核对。

