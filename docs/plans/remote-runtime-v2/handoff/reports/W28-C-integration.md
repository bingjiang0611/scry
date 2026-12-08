状态：待核验

# W28-C 集成检查（A/B/C 合并树）

主报告见 [W28-C.md](W28-C.md)；逐项细节见 [W28-C-evidence.md](W28-C-evidence.md)。

第三轮按维护者定的顺序在 `exec/W28-C` 上自己做：先 `git merge --no-edit origin/exec/W28-A`，再
`git merge --no-edit origin/exec/W28-B`，不 rebase、不推送对方分支。合并都在本分支完成，结果就是本 PR 的历史。

| 合并 | 提交 | 冲突 |
|---|---|---|
| A `72872187` | `e63da39d` | `schema.ts`、`orchestrator.ts`、`orchestration-catalog-scan.test.ts` |
| B `da7e8621`（已含 A） | `981b1780`、`e3734767` | `schema.ts`、`codex-client-pool.ts`、`ChatTurnAssistant.test.tsx` |

第二轮曾在一个独立 worktree（`~/work/scry-W28-integrate`，**未推送**）里从 `exec/W25` 起依次合并三路做过一次预检；
那次的结论仍然成立，但它早于本路最后两次 Codex 改动，所以本轮重做，并把每一处冲突重新处理一遍。

## 冲突与处理

| 冲突 | 处理 |
|---|---|
| `schema.ts` 迁移撞号 | A 占 `ORCH_DDL_V19`（`orch_provider_session.generation`）。实测 **B 也占 V19**（同一个 B 版本里 generation 已从 A 带回），所以本路的 `discarded_at` 排到 `ORCH_DDL_V20`，`ORCHESTRATION_SCHEMA_VERSION` 19 → 20 |
| `orchestrator.ts` import 段 | 两边都保留：A 的 `decideSessionMetadata` 与本路 `decideRunRewind` 是不同命令 |
| `ChatTurnAssistant.test.tsx` 测试块 | 两边都保留（A 的 resume fallback 说明 + 本路的倒回入口三条），`copy` 与 `rollback-copy` 两个 import 合并 |
| `daemon/orchestration-catalog-scan.test.ts` 用例块 | A 把这组 `it.each` 迁到 `orchestration-catalog-scan-ordinal.test.ts`；本路取 A 的结构，删掉原文件的重复副本，并把 v5 降级 SQL 换成 `orchestration-v5-downgrade.ts`（含 `discarded_at`），否则 `v5 upgrade`/`v5 pruned` 两态会因重复列失败 |
| **`codex-client-pool.ts`（本轮关键）** | 见下一节 |
| 发送请求契约 `confirmFresh` | B 删掉了该字段（改为自动开新会话）。本路在 `host-process-handoff-cursor.test.ts` 与冒烟脚本里的两处发送字段一并删掉；B 的 `da7e8621` 自己也改了同一处用例，合并后只有一份 |

## `codex-client-pool.ts`：把倒回接到 B 的注册表

本路的 `requestOnOwnedThread` 原来用 `clientActivity` / `clientLastUsed` / `scheduleClientShutdown` 自己数活动；
B 把这些换成了 `ProviderSessionRegistry`，这份代码合并后**编译不过**（`clientLastUsed` 已不存在）。按注册表重写：

- **找持有者**：先看池内已知的加载状态（`hasLoadedThread`），没命中再向各 client 发 `thread/read`
  确认线程状态并跳过 `notLoaded`；这就是「Codex 拒绝第二个 writer」那条限制的落点。
- **回退期间占住会话**：`registry.begin(entry)` 把会话标成忙并清掉空闲计时器，空闲释放不会在回退中途关掉进程。
- **结束后重新计时**：`registry.settle(entry, { reusable: true })` 是池里「一轮结束」的同一条路径，空闲窗口从回退
  结束那一刻重新开始。
- `recordNativeSession` 改用 `registry.noteNativeSessionId(entry, threadId)`，与 B 的记录口径一致。

测试（`src/main/providers/codex-client-pool.test.ts`）：`G6: keeps the session alive while a rewind runs on it, then
restarts the idle clock`。先让上一轮结束（空闲计时已开始），再发起回退，把时钟推过空闲时限：进程仍在；回退结束后
再推 1 秒才收到 `idle` 释放。**负向对照**：把 `registry.begin` 去掉（只用 settle）→ 红，`['idle']` 提前出现。

## 真实 Provider：回退走的是注册表里同一个会话

`node scripts/rewind-provider-smoke.mjs`（临时 HOME、临时 userData、临时 Git 工作区）：

- 两轮真实 Codex 对话结算 → 真实界面入口倒回 → 回执「已倒回」→ 被丢弃轮次从 App 读数消失 → 下一轮结算，
  序号 1、3；
- 倒回后让 Provider 自己写 `answer.txt`：它写 `NONE`，不再认 `ALPHA-7781`；
- **同一进程证据**：宿主停止后用同一构建只读读库，`orch_provider_session` 里承载该原生会话的行只有一条，
  `opened_at` 早于点击倒回的时间点、`released_at` 为 NULL。换一个进程会另写一行，或在同一行上把 `opened_at` 推后。

宿主以 `locking_mode=EXCLUSIVE` 打开数据库，第二个连接读不到运行中的库（实测 `database is locked`），所以这条
证据在停止之后取，不在回退中途取。

## 集成后验收（全部在合并树上）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `node --experimental-strip-types scripts/main-import-boundary.mjs --strict` | `reachable=192`，未增加 |
| IPC 矩阵 `--write` | 无 diff（本路没有新增通道）；矩阵测试在全量 vitest 内通过 |
| 全量 `npx vitest run` | **7207 通过 / 9 跳过** |
| `npm run test:shell` | PASS |
| `npm run design:audit` | `no findings` |
| `npm run check:source-comments -- --base origin/exec/W25` | 通过 |
| 开发版三分片 `--dev` / `--dev-files-only` / `--dev-steer-only` | 全部 exit 0 |
| `npm run pack:artifact`（含 `npm test`、electron-rebuild、electron-builder、`check:packaged-app`、`smoke:electron`） | exit 0 |
| `swift test --package-path experiments/remote-g0/swift` | 122/122 |
| `xcodebuild -scheme ScryRemote -sdk iphonesimulator build` | `BUILD SUCCEEDED` |
| 真实 Codex 倒回 | `REWIND_SMOKE=passed`，`sameProcessForRewind: true` |

顺序按任务单：先 electron-rebuild 打包与冒烟，再 `npm rebuild better-sqlite3 node-pty` 后跑全量 vitest。合并树上一遍
就全绿，没有需要重跑的用例。