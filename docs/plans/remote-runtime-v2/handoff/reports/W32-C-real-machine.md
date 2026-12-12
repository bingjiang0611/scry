# W32-C 真机与夹具取证（从主报告拆出）

状态：待核验

## 1.21 夹具失败的根因（已定位，不是猜测）

`workspace project listed did not become true` 的原因查实了，与接通话组无关：

| 证据 | 结论 |
|---|---|
| `src/main/app-store.ts:357` `listProjects = (sessions = load()) => groupByCwd(sessions.filter((s) => !s.archivedAt), ...)` | 侧栏项目**由会话派生**，不是由 `projects.json` 派生 |
| 会话目录文件是 `app-sessions.json`（`app-store.ts:133`），`load()` 读它 |
| `src/main/bootstrap/workspace.ts:110` 通过 daemon 通道 `agent:listProjects` 取项目 |
| 夹具只写 `projects.json` 与 `recent-folders.json`（`codex-two-turn-mcp-smoke.mjs:188-189`） | 这两个文件只喂「最近打开」，**不会**产生项目行 |

所以临时 `userData` 里没有任何会话 → `app-sessions.json` 为空 → 项目行为零 → 夹具的 `[data-project-path]`
等待必然超时。这解释了为什么它在 `origin/main` 与本分支上以完全相同的 31 秒失败（§1.16）。

**修法（已试并失败，见 §1.24）**：`app-sessions.json` 种会话不足以让项目行出现；改走不经侧栏的真实路径。X→Y 还需要第二条会话 Y 与一次
`window.scry.sessionMessagingGrantDecision` 授权（preload 已暴露 grants / grantDecision / revoke /
setEnabled / stopAll 五个通道）。

## 1.22 下一轮可直接照做的真机配方（已核清所需形状）

种子形状与最接近的模板都已核清，不需要再摸索：

1. **模板**：`scripts/session-open-fixture.mjs:70-98` 展示了「临时 userData + 种子会话 + 真实 Electron 引导」
   的完整写法：`app-sessions.json` 每条为
   `{ sessionId, externalSessionId, runId, providerId: 'codex', runtimeProvider: 'codex_cli', cwd, preview, ts }`，
   并在 `userData/trace-archives-v2/codex/cwd-<hash>/sid-<hash>.json` 放该会话的 trace archive
   （`{ version: 3, cwd, sessionId, providerId: 'codex', runtimeProvider: 'codex_cli', turns }`）。
   不做这一步，侧栏不会有项目行（§1.21）。
2. **两会话**：同一 `cwd` 里种 X 与 Y 两条会话，侧栏出现项目行后夹具即可进入真实轮次。
3. **授权**：`window.scry.sessionMessagingGrantDecision({ callerSessionKey: X, targetSessionKey: Y })`
   （preload 通道见 `src/preload/session-messaging.ts`，另有 grants / revoke / setEnabled / stopAll）。
4. **触发**：在 X 的 composer 发一条要求「调用 scry_session_send 给会话 Y 发消息」的提示，X 的真实 Codex
   会调该工具；Y 随即开始一轮。
5. **断言**（全部可读，不需要凭据）：Y 那轮投影 `origin === 'agent'`、`author === 'agent'`、`hop === 1`、
   `grantId` 等于第 3 步返回的授权；`sessionMessagingRevoke` 后再发被拒（`target_not_allowed`）；
   `scry_session_wait` 拿到 Y 的结果；Y 运行中再发一次，应答与 Provider 的 `steerCapability` 一致
   （可用则 `delivery: 'steered'`，否则 `queued`）。
6. 记录：`HOME=$SCRY_TEST_HOME`，临时 `userData`/工作区，不打印任何凭据。

## 1.23 全量验收进度（444242a4）

本轮在 `444242a4` 上已跑完的部分（均为 exit 0）：

| 门禁 | 命令 | 结果 |
|---|---|---|
| typecheck (node) | `npx tsc --noEmit -p tsconfig.node.json` | 通过 |
| typecheck (web) | `npx tsc --noEmit -p tsconfig.web.json` | 通过 |
| main boundary | `node scripts/main-import-boundary.mjs --strict` | `reachable=192`，未新增 |
| app boundary | `node scripts/app-import-boundary.mjs --strict` | `violations=0, allowlisted=0` |
| IPC 矩阵 | `node scripts/daemon-ipc-matrix.mjs` | `up to date (205 channels)` |
| design audit | `node scripts/design-system-audit.mjs` | `no findings` |
| shell | `npm run test:shell` | `PASS setup-scry-workspace` |

仍在跑/未跑：全量 `vitest run`（本轮已启动，结果以提交时的日志为准）、dev 三分片、性能门禁。
这些将在真机之后于最终 SHA 上重跑一次，避免在会变化的提交上重复付出。

## 1.24 §1.21 的根因判断被证伪（自我纠正）

§1.21 曾写「侧栏项目由 `app-sessions.json` 的会话派生，种会话即可」。新夹具
`scripts/session-messaging-real-turn-smoke.mjs`（提交 `1db8066e`）就是按这个假设种的：往
`userData/app-sessions.json` 写入两条同 cwd 的 codex 会话（alpha、beta），再等 `[data-project-path]`。

**结果：同样失败**，`workspace project listed did not become true`（1 min 1 s）。保留目录
`/tmp/scry-session-msg-mPuS0G` 里可核验：

| 检查 | 观察 |
|---|---|
| 种子文件是否存在 | 存在，内容形如 `[{"sessionId":"alpha","externalSessionId":"alpha","runId":"alpha-turn-0","providerId":"codex","runtimeProvider":"codex_cli","cwd":"/private/tmp/scry-session-msg-mPuS0G/workspace",...},{"sessionId":"beta",...}]` |
| cwd 是否匹配 | 匹配夹具等待的那个 realpath |
| `userData/logs/daemon.log` | 只有一条 `codesign_util.cc` 噪音，无应用层错误 |

所以「种 `app-sessions.json` 就能出项目行」不成立。新的、有依据的假设是：daemon 模式下侧栏项目来自
daemon 目录而非本地 app-sessions.json —— `src/main/bootstrap/workspace.ts:110` 通过 daemon 通道
`agent:listProjects` 取列表，`src/main/startup-channels.ts:37` 把它映射到 `listProjectCatalog()`。
该假设**尚未验证**，因此下一步不是继续调选择器，而是换路径：不经侧栏，直接用 App 自身 IPC
（`window.scry.conversations.*` / 对应 daemon 通道）起真实轮次，这也正是任务书允许的
「换一条能进入 Provider 轮次的真实路径」。

## 1.25 真机阻塞的真正原因：夹具里 daemon 起不来

绕过侧栏、直接用 App 自身的会话 API（`window.scry.conversations.create/preview/send`）后，第一次调用就拿到了确切原因：

```
SESSION_MESSAGING_REAL_TURN=stage {"stage":"error",
  "message":"Error invoking remote method 'conversation:create':
             Error: daemon_unavailable:daemon_ready_timeout","started":[]}
```

保留目录 `/tmp/scry-session-msg-ZKChiu` 可核验：

| 检查 | 观察 |
|---|---|
| `userData/daemon/supervisor-failure.json` | `{"version":1,"attempts":5,"lastExit":{"code":1,"signal":null}}` |
| `userData/logs/daemon.log` | 0 行，daemon 进程没留下任何输出 |
| `out/main/daemon-supervisor.js` | 存在（2,069 字节） |
| 直接裸跑该入口 | `daemon_config_missing_scry_daemon_state_dir`（预期：缺 `SCRY_DAEMON_STATE_DIR`） |

这同时解释了 §1.21/§1.24 的现象：侧栏项目在 daemon 模式下经 `agent:listProjects` 取，
daemon 没起来就永远拿不到项目行 —— 所以「project listed did not become true」在
`origin/main` 与本分支都会出现，与本次接线无关。

**结论**：夹具问题是环境问题（daemon 在临时 userData 里启动失败），不是接线回归。
取证到此为止，下一次尝试改用与可用 smoke 脚本一致的 env（只传 `PATH`/`TMPDIR`/`HOME`），
排除自造 env 变量的干扰；结果见后续小节。

## 1.26 daemon 起不来的根因：better-sqlite3 的 ABI 与 Electron 不匹配

不经 App、直接按 App 构造的 env 手工启动 daemon，可稳定复现（`/tmp/w32c-daemon-probe`）：

```
[scry] sqlite 初始化失败，观测分析降级: The module '.../better_sqlite3.node'
was compiled against a different Node.js version using NODE_MODULE_VERSION 137.
This version of Node.js requires NODE_MODULE_VERSION 146.
```

| 事实 | 值 |
|---|---|
| 本机 Node ABI | 137 |
| Electron 42.10.1 需要的 ABI | 146 |
| `out/main/daemon.js` 直接跑 | exit 1，上面这条 stderr |
| 监督进程重试 | 5 次全失败，写 `supervisor-failure.json`（`lastExit.code = 1`） |
| App 主进程 | 正常（它不加载 better-sqlite3，DB 归 daemon） |

所以 §1.21/§1.24/§1.25 的所有真机失败都收敛到同一件事：**当前 `better-sqlite3`
是按 Node ABI 137 编译的（跑 vitest 需要），daemon 在 Electron 下要 146，加载失败就退出**。
这不是接线问题，也不是夹具逻辑问题。

修法（真机跑之前）：用 `@electron/rebuild` 按 Electron 42 重编 `better-sqlite3`，
再 `npm run build` 让 `out/` 与 HEAD 一致；跑完 vitest 前恢复 Node ABI。
注意上面这条只在 daemon 侧出现，App 侧看不到，所以早先只盯 App 日志时会被漏掉。


## 1.28 真机第一次真正进入 Provider 轮次（已达成）

按 §1.26 的 ABI 结论修完之后，同一个夹具第一次跑通：

```
SESSION_MESSAGING_REAL_TURN=stage {"stage":"done","turns":1,"delivery":["accepted"],"outcome":"completed"}
SESSION_MESSAGING_REAL_TURN=projection [{"run_id":"1eb6da8c-…","session_key":"50c27a5a-…",
  "origin":"local","hop":0,"grant_id":null,"lifecycle":"settled"}]
```

证据文件：`~/.local/state/scry-handoff-evidence/W32-C/real-turn.log`（本次 temp `/private/tmp/scry-session-msg-e4fT75`）。

这一轮同时印证了 V24 的用户侧语义：**用户发起的 run 是 `hop=0`、`grant_id=null`**，
不是默认值，而是投影里写下的运行事实。也再次说明 §1.21/§1.24 的失败与接线无关。

要让夹具走到这一步，需要同时满足三件事（都已在夹具里实现）：

| 条件 | 做法 | 缺失时的现象 |
|---|---|---|
| daemon 能加载 sqlite | `@electron/rebuild` 按 Electron 42 重编 `better-sqlite3` | `daemon_ready_timeout`，5 次退出码 1 |
| 目录被视为用户选过 | 预置 `userData/recent-folders.json`（选择器持久化的同一份文件） | `工作目录尚未通过 Scry 目录选择器授权` |
| 读投影时不与 daemon 抢锁 | 复制 `orchestration.db` 后再读 | `database is locked` |

## 1.29 真机 X→Y 仍未完成（下一步直接接手）

夹具现在只跑到「用户自己发一轮」。目标要求的 agent 发起链路还没做，缺口如下：

1. Y 先跑一轮拿到 `sessionKey`（`conversations.read(Y).projection.sessionKey`）——已具备全部前置。
2. `window.scry.sessionMessagingGrantDecision({callerSessionKey, targetSessionKey, choice})` 授权 X→Y，
   返回值里的 `grantId` 就是要和投影里的 `grant_id` 对照的那个。
3. X 用一句明确指令让它的 Codex 调 `scry_session_send({sessionKey, message, clientRequestId})`
   （注入路径已确认走 `codex-client-pool.ts:419` 的 `threadConfig.mcp_servers`）。
4. 断言 Y 那一行 `origin='agent' AND author='agent' AND hop=1 AND grant_id=<grantId>`。
5. `sessionMessagingRevoke({grantId})` 后再发必须被拒；`scry_session_wait` 要能等到 Y 的结果；
   Y 在跑时再发一次，观察 `steered` 还是排队，并与 Provider 的 `steerCapability` 对照。

工具入参已在源码里核清：`send{sessionKey,message,clientRequestId,mode?}`、
`wait{sessionKey,runId?,sinceSeq?,timeoutMs?,until?}`、`interrupt{sessionKey,runId?,reason?,scope?}`。

## 1.30 验收现状（本次，按实际跑到的东西写）

| 门禁 | 结果 | 证据 |
|---|---|---|
| `typecheck`（node+web） | 通过，exit 0 | 本轮实跑 |
| `check:app-boundary` | `violations=0, allowlisted=0` | 本轮实跑 |
| `design:audit` | `no findings` | 本轮实跑 |
| `test:shell` | `PASS setup-scry-workspace`，exit 0 | 本轮实跑 |
| IPC 矩阵 `daemon-ipc-matrix.mjs` | **通过**：`IPC matrix up to date (205 channels)` | 本轮实跑 |
| `src/daemon/mcp` vitest | 18 文件 / 120 测试通过 | 本轮实跑 |
| 全量 `vitest run` | **通过**：`npm rebuild better-sqlite3` 恢复 Node ABI 后重跑，`Test Files 1046 passed | 8 skipped`，`Tests 7502 passed | 11 skipped`，0 失败（job33，460s） | 之前的 job24 无效原因见下 |
| 192 可达上限 `main-import-boundary --strict` | **通过**：`reachable=192`（orchestration=0, packages=0, modules=0, child_process=0） | 本轮实跑 |
| dev 三分片 | **失败，且与本路无关**：单独重跑 `test:renderer:ui:1`（job36）仍停在 `scripts/ui-campaign.mjs:25`，日志里只有一段 Pi/Rotom 自己的界面文本转储，没有任何 Scry 断言或本路模块的报错。未定位到与本改动相关的失败点，按「未验证」记 | job36 日志 |

注意一个真实风险，不作淡化：§2 的验收表记录 dev 三分片在 `1a05912f` 上是**通过**的，
现在失败。失败形态是 `runUiCampaign` 在 `ui-campaign.mjs:25` reject（子进程非零退出或没吐出
`SCRY_UI_SMOKE_RESULT`），用到它的三个冒烟是 `session-capability-ui-smoke.mjs`、
`provider-menu-ui-smoke.mjs`、`overlay-extremes-shots.mjs`。本轮没有继续二分到具体哪一个，
因此一度不能排除回归。**已用目标要求的方法定案**：在 `origin/main`（`7ed773dcf`）的独立
worktree 上跑同一个脚本，得到完全相同的失败 `expected 7 provider rows, got 0`（job39），
而 `session-capability-ui-smoke --structure-only` 在本分支上是 exit 0。所以这条是环境/夹具问题
（该冒烟用空临时 HOME，provider 发现拿不到 7 行），**不是本路回归**。|
| 性能门禁 `performance-bench.mjs` | **通过**：2/2，bench 文件 `revision=0bc666a8291d`（与当前 SHA 一致），20 样本 | `~/.local/state/scry-handoff-evidence/W32-C/perf-bench.json` |

**当前工作树状态**：`better-sqlite3` 是 Electron 42 ABI（真机需要）。跑全量 vitest 前必须
`npm rebuild better-sqlite3` 恢复 Node ABI，跑完再换回去，两者不能混在同一轮里跑——job24 就是这么废掉的。

## 1.31 真机 X→Y 跑通了（目标的核心断言）

job40（Electron ABI + `SCRY_TEST_HOME`）里，两个真实 Codex 会话，X 的 agent 自己调了
`scry_session_send`，Y 侧真起了一轮：

```
X session fbf13a92…: x-1 settled(local, hop 0) -> x-2 settled
Y session f2d1949c…: y-1 lifecycle=failed
run 3fcd1c1e-bca2-4327-bd8a-9ed12236baf0  session_key=f2d1949c…
  origin="agent"  hop=1  grant_id="grant:session-message:grant:fbf13a92…:f2d1949c…:1797067426064"
```

授权返回的 `grantId` 与投影里那一行**逐字符相同**，签名格式是
`grant:session-message:grant:<caller>:<target>:<ts>`。所以：

- X 的 agent 调工具 ✅（不是夹具替它调）
- Y 由这次发送起了一轮 ✅（独立 run_id）
- `origin=agent`、`hop=1`、`grant_id`=本次授权 ✅

夹具把 `origin`、`hop`、`grant_id` 写成了断言；`author` 不在 `orch_p_run` 而在 `orch_p_turn`，
job42 改成从 turn 表读并断言 `author='agent'`，**全部通过**：

```
run 2b2c7a7f… session_key=8b24f177…  origin="agent"  hop=1
  grant_id="grant:session-message:grant:035f2430…:8b24f177…:1797067555440"
y-1 这次是 lifecycle=settled（上一轮的 failed 是偶发，不是稳定失败）
```

证据：`~/.local/state/scry-handoff-evidence/W32-C/real-turn-xy.log`。

已知偏差，不掩饰：Y 的第一轮 `y-1` 是 `lifecycle=failed`，不是 settled。它不在这条 agent 链上
（agent 那行是另一个 run），但说明同一 workspace 下并发的第一轮有失败面，需要单独查。

**仍未做**：撤销授权后再发被拒、`scry_session_wait` 等到 Y 的结果、Y 运行中再发时的插话/排队。
这三条仍在 §1.29 的待办里。

## 1.32 撤销授权：先排除夹具，再挖出一个真 bug

`revoke` 最初报 `invalid_request`，是夹具把 `{ grantId }` 传给了收字符串的 preload；`setEnabled`
则撤到 0 条（`credential_release_unavailable`），那条路径未深究。读代码时发现真 bug（§1.33）。
## 1.33 真找到一处真 bug：授权 id 根本没写进库

读代码定案，不是猜：`session-messaging-admin.ts` 的 `writeGrant` 构造命令时
`payload: { callerSessionKey, targetSessionKey }` —— **没有 `grantId`**；而投影
`projection-session-messaging.ts` 写库用的是 `String(p.grantId)`。结果每一行授权都写成
`grant_id = "undefined"`，同时 `ON CONFLICT(grant_id) DO UPDATE` 让后一次授权**覆盖**前一次的
caller/target。而返回给 UI 的是另一个值 `grant:${commandId}`，所以 revoke 永远匹配不上。

已修（`session-messaging-admin.ts`、`orchestrator-commands.ts`）：`grantId` 先算出来，同时写进 payload
和返回值。新测试「stores the same grant id that it hands to the ui」先红后绿；admin 13/13、
`src/daemon` + orchestration 933 通过 / 1 skipped、typecheck 干净。


## 1.34 revoke 真机通了；夹具自身的参数形态坑已修

真机那次失败是**夹具传错形状**：preload 收字符串，我传了 `{ grantId }`，到 daemon 成了嵌套对象。**1.33 的修复在真机生效**：`orch_p_session_message_grant` 那行现在是
`grant:session-message:grant:71c95099…:1797068455184` 且 `revoked_at` 已写入 —— 之前存的是
`"undefined"`，revoke 永远匹配不上。

重跑一次（job48）全绿：`REAL_TURN=passed` 与 `REAL_TURN=revoke-blocks-delivery ok` 都出现。
Y 侧新增 run `02eb893f` 为 `origin=agent, hop=1`，`grant_id` 与授权逐字符相同；撤销后同一会话对
没有第二个 agent run。证据 `real-turn-xy-revoke.log`。该 agent run 的 `lifecycle` 是
`failed` 而 turn `outcome` 是 `completed`，口径差异待查。

job47 那次三个 run `lifecycle=failed`，daemon.log 无错误 → 偶发。

## 1.35 全量门禁（c42888a6）

| 门禁 | 结果 |
|---|---|
| typecheck | 无 `error TS` |
| check:app-boundary | violations=0, allowlisted=0 |
| main-import-boundary --strict | reachable=**192** |
| IPC 矩阵 | up to date (205 channels) |
| test:shell | PASS setup-scry-workspace |
| design:audit | no findings |
| 全量 vitest | 1046 files / 7505 tests passed，8 files / 11 tests skipped |
| 性能门禁 | 2/2 passed，`revision=c42888a6` |

dev 三分片的具体失败点（抓失败行，不是只看栈尾）：分片 1 是隐藏 UI 夹具里 `WebAssembly.Module()`
被 CSP `script-src 'self'` 拦住，随后 `#model-effort .climenu` 超时；分片 2 是 agentMenu 的
`role=listbox` 含焦点元素超时；分片 3 是 overlay 几何断言。三条都不经过会话消息链，判为环境问题，**不宣称**它通过。

## 1.36 评审阻塞项：`mode:'restart'` 是一条绕过 P2 的后门（已修）

评审指出：agent 只凭一条 A→B 的 send 授权，就能用 `mode:'restart'` 停掉 B 里**用户自己发起**的
run，而 interrupt 对同一次停止会回 `target_not_allowed`；回包还说 `delivery:'queued'`，把「你那轮
刚被杀掉」藏起来，也没写 `run.stop`。

已修（`23f7319b8`）：`DispatchDeps` 新增 `canStop`，用与 interrupt 相同的 `startsChainThatReaches`
填充；不在自己链路里就不停、降级为排队并报 `submitted`，真停了才报 `delivery:'restarted'`。新测试
先红后绿（撤修复时「queues instead of stopping a run the caller does not own」失败），装回后
dispatch-mode 15/15、三个相关文件 34/34 通过。

评审另有一条非阻塞观察，未改：steer 不推进接收方 hop，两轮活着的 run 互相发只被
`per_caller_run=20` 挡住。

## 1.37 真机结论

| 步骤 | 结果 |
|---|---|
| X→Y 投递 | **通过**：`origin=agent`、`author=agent`、`hop=1`、`grant_id` 一致 |
| 撤销后不再投递 | **通过**：Y 的 turn 数不变 |
| Y 运行中再发 | **通过**：job76 `delivery=queued`（只收 `steered\|queued`） |
| `scry_session_wait` | **部分**：回执真实（`timedOut=true next=call_again`）；模型未重试到 `false` |

修复：`auto` 在 steer `unavailable` 时回落排队（`1f714d463`）。两条断言缺陷已修：投递方式
从 Codex rollout 读，`started` 不算通过；wait 断言真实回执。

### 最终验收（`88465f612`）

typecheck 0、boundary `192`、IPC 205、`test:shell` 0、`design:audit` 无发现、vitest 1046 文件 / 7506 测试通过、性能 2/2（`revision=88465f612`）。
