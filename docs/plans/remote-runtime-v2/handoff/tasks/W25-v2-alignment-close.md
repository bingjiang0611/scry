# W25 · 收尾 V2 对齐并补上增量交接

目标：把 W20 没做完、核验发现「说过头」的 V2 对齐项全部做完，并补上「增量交接」。全部做到、全量验收通过、推送并开 PR 后结束；不合并。

## 起点与产出

- 等文档清理那批改动合入 main 后，从最新的 `origin/main` 新建本地分支 `exec/W25`，推送同名远端分支。不要 rebase、不要 force push、不要改写历史；和 main 有冲突就用 merge。
- 依据：`docs/plans/remote-runtime-v2/V2-alignment.md`（差异清单），下面「核验结论」是对 main `3230fcd9` 逐条核过代码和测试的结果，以它为准，不以 W20 报告的自述为准。如果 W20 的几份报告已经被文档清理删掉，不要恢复。
- 报告写到 `docs/plans/remote-runtime-v2/handoff/reports/W25.md`，第一行是状态（进行中 / 待核验）。每一项写：改了什么、提交 SHA、测试名、负向对照（去掉修复时哪条测试会红）。只做了接口级验证的写「接口级」，不要写成端到端；做不到的写「受阻」并给证据，不用猜测代码占位。
- 参照实现：t3code（https://github.com/pingdotgg/t3code）`apps/server/src/orchestration-v2/`，只读，不拷代码。

## 核验结论（要处理的问题）

1. D2 没接进生产：`src/host-runtime/orchestration/dispatch-mode.ts` 的 `dispatchMessage` 只有它自己的测试调用。设备 `submit` 能收 `mode: queue|immediate`（`src/main/remote/inner-mtls-dispatch.ts`），但桌面远程和 iPhone 都不发 `mode`。
2. D1 只有宿主一半：用户自己排队的消息仍在 renderer `useState`（`src/renderer/app-state.ts` 的 `sessionPromptQueues`），App 发送从不带 `claimMode: 'queued'`。进宿主队列的只有 agent 唤醒、用量续跑、重启后继续三种来源。
3. 队头派发后，后面排队项的 `queue_position` 不重新编号（`src/shared/host-queue.ts` 原样用宿主给的位次）。
4. `claimMode: 'queued'` 提交时会话恰好空闲，走 immediate 分支却仍写 60 秒 `expires_at`（`orchestrator.ts` 中 `expiresAt` 的条件）。
5. B1 收尾没做：派发器仍从旧派发台账读意图明细，并用 `markDispatched` 作第二道防重（`src/main/remote/remote-dispatcher.ts` 的 `#pumpOutbox`）；`shadow-mirror.ts`、`shadow-routing.ts` 仍在派发链上；模块没按真实职责改名；`legacy.mirror` 还登记在 `effect-policy.ts`，没有生产者。
6. A2 只有 Claude 持久保存「本会话内允许」规则；Qoder、Codex、Pi、OpenCode、Antigravity 没接。
7. A3：`run.content_gap` 在 `projection.ts` 是空分支，`promoteLastRunOutcomeToExact` 会把输出采集失败的运行也标成 `exact`。
8. B3：`src/daemon/orchestration-catalog-access.ts:159` 新会话的 key 取 App 的 `row.sessionId`。查清它在所有路径上是否可能等于 Provider 原生 id；可能的话，改成一律分配 App 自己的 key（`native:<hash>` 或 UUID），已有数据不迁移。
9. D5：`ChatView.tsx` 固定传 `hasCheckpoint: 'unknown'`，宿主已经在订阅里发 `hasCheckpoint`，没接上。
10. D6：iPhone 不按详情游标（`d6:<n>`）翻更早的页。
11. 缺口：增量交接。`orch_provider_session` 没有「已同步到哪一轮」，切换 Provider 或原生续接失败（C4）时没有只补增量的机制。

## 要做的事（按这个顺序）

1. D1 用户队列以宿主为权威
   - App 发送在会话忙时走 `claimMode: 'queued'`；renderer 的队列改为宿主队列的视图，不再自己持有。退出、刷新、daemon 重启后队列还在，Mac、桌面远程、iPhone 看到同一份。
   - 现有队列界面的能力（编辑、调序、删除、发送下一条）不能丢。宿主缺对应命令就补命令（取消已有 R11 的 `run.stop` 路径；调序、改正文要新命令，走 decide + 单事务，带回执），并给 iPhone、桌面远程开放同样的操作或明确只读。某项做不成宿主权威时停下来问维护者，不要悄悄删功能。
   - 同时修第 3、4 条。
2. D2 接进生产：App 的发送、排队、插话、中断后重启都经 `dispatchMessage`；桌面远程和 iPhone 的「排队发送」发 `mode: 'queue'`。steer 和 restart 仍只在宿主内。
3. B1 收尾：派发只读 outbox 与正文存储（意图明细从 outbox 载荷或 body store 取），去掉台账作为派发依据和防重；拆掉 shadow 模块的派发依赖并按职责改名；删除 `legacy.mirror`，旧库里残留的行由现有「未知 kind 置 failed」路径处理，并加测试。`host-process-orchestration-r2-queued-restart`（SIGKILL 后恰好执行一次）和 p4-2 恢复测试必须保持通过，断言不放宽。
4. A2：其余 Provider 有等价机制的就接持久规则，重开进程时带上；没有的在 `session-capabilities.ts` 里声明不支持，界面不显示「本会话内允许」。
5. 第 7、8、9 条。
6. D6 iPhone 翻页：`swift test` 加用例，`xcodebuild` 构建通过。
7. 增量交接（新的 F 项）
   - 先在 `V2-alignment.md` 加 F 节，写清设计再写代码。参照 t3 `ContextHandoffService.ts` 的 `prepareProviderHandoff` / `prepareForkDelta` 和 handoff 预算、coverage。
   - 每个 Provider 会话记录已同步到的轮次（`orch_provider_session` 或绑定表加列，迁移带测试）；切换 Provider、原生续接失败需要新开会话时，只注入该轮次之后的增量，超预算按 t3 的方式截断并在事件里记录覆盖范围。
   - 测试至少覆盖：切 Provider 只补增量；游标在原生续接成功时推进；超预算截断有记录；无游标时整段交接。
8. W23 去掉每轮身份注入后，Qoder 在默认配置下应能复用进程。用真实 Provider 在临时 HOME 和临时 Git 工作区里复测第二轮首段文字；配额或登录不允许就记「受阻」。
9. 文档：`V2-alignment.md` 逐项标记状态；`P4-orchestration-plan.md` §10 仍说谱系没实现，改正；`scripts/daemon-ipc-ops.json` 与 IPC 矩阵用 `node scripts/daemon-ipc-matrix.mjs --write` 重新生成，不手改。

不做：Claude 常驻会话、C3(c) Claude 后台任务停止、C5 空闲压缩（维护者已决定延后）；P6；差异清单「明确不做」和「以后再说」里的项。

## 规则

- 测试只用临时 HOME、临时 userData、临时工作区。不碰真实的 `~/.scry`、真实工作区的 `.scry`、`com.scry.daemon` 和日常 App。
- 不用 `--no-sandbox`，不用 `pkill`/`killall`。
- 不放宽任何门限、预算、断言、棘轮；不跳过测试。失败的测试最多重跑一次；「不稳定」不算根因，要写出真实原因。
- 每个行为修复先写会失败的测试，再修；报告里写负向对照。
- 单文件小于 20,000 字节，已有文件不豁免。用 `node scripts/check-staged-file-size.mjs` 时看它自己的退出码，不要接 `| head`。
- `node scripts/main-import-boundary.mjs --strict` 的可达模块数不能增加。
- 不发布 npm 包，不动 dist-tag。
- 做完后另起一个只读子 agent 做独立评审：先读报告的声明，再对着代码核，只报阻塞项；阻塞项修完再复验。

## 全量验收（在最终受测 SHA 上跑，写进报告）

- `npm run typecheck`
- `node scripts/main-import-boundary.mjs --strict`
- IPC 矩阵测试
- 全量 vitest
- `npm run test:shell`
- `npm run design:audit`
- 开发版三分片：`node scripts/electron-security-smoke.mjs --dev`、`--dev-files-only`、`--dev-steer-only`
- 重新打包后 `npm run smoke:electron`（先 electron-rebuild，跑完 `npm rebuild better-sqlite3 node-pty` 再跑 vitest）
- `swift test --package-path experiments/remote-g0/swift` 和 `xcodebuild -scheme ScryRemote -sdk iphonesimulator build`

全部通过后推送 `exec/W25`，开 PR（正文列出每项状态和验收结果），不合并，等维护者。
