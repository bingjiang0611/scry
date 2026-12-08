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

