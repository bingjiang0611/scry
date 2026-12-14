状态：待核验

# W28-C 集成检查（A/B/C 合并树）

主报告见 [W28-C.md](W28-C.md)；逐项细节见 [W28-C-evidence.md](W28-C-evidence.md)。

A（`#286`）与 B（`#289`）已进 main，但都是 **squash 合入**，原提交不在 main 上；直接 `git merge origin/main` 会产生一百多处
冲突。第四轮改为合维护者补在 `exec/W25` 上的同步提交 `610c80f3`：父提交含 main、`exec/W28-B` 与上一次同步 `97db5080`，
**树与 main 完全一致**（两边树都是 `490c7361`）。

开工前核对（不成立就停）：`git rev-parse origin/exec/W25` = `610c80f32bd7959b44df992cd8c38828d0d1d67f`；
`git merge-base --is-ancestor origin/main origin/exec/W25` 通过。

| 合并 | 提交 | 冲突 |
|---|---|---|
| `origin/exec/W25`（`610c80f3`，树=main） | `941c9b9f` | 只有 `schema.ts` |

第三轮曾在 `exec/W28-C` 上直接合并过 A、B 的原分支（`e63da39d`、`981b1780`、`e3734767`），那段历史仍在，结果也仍在树上；
第四轮把 main 的最终状态接了进来，A、B 之后各自的改动随之生效。

## 冲突处理：`schema.ts` 迁移号从 V20 移到 V22

只有一处冲突，与维护者预告一致。B 的第三轮（`12861180`）新增 V21：重建 `orch_binding`（去掉 `UNIQUE(session_key)`、
加 `is_current`），并把 V20 留成空数组。本路的 `discarded_at` **不能**继续用 V20——B 先发布，任何被 main 打开过的库
都是 `user_version = 21`，V20 的语句永远不会再跑，列就缺了。最终：

| 版本 | 内容 |
|---|---|
| `V19` | B 的 `orch_provider_session.generation` |
| `V20` | 空数组，永久空号；注释写明「曾预留给 W28-C，B 先发布后不能再用，见 V22」 |
| `V21` | B 的 `orch_binding` 重建，逐字节取自 `origin/exec/W25` |
| `V22` | `ALTER TABLE orch_p_turn ADD COLUMN discarded_at INTEGER` |

`ORCHESTRATION_SCHEMA_VERSION = 22`；`ORCHESTRATION_MIGRATIONS` 末尾依次 V19、V20、V21、V22。迁移运行器按数组下标取版本
（`migrations[version]`），所以 main 的 21 号库只会跑 `migrations[21] = V22`。

机械核对：main 21 条、本路 22 条；除 V20→V22 搬家外上游每条声明逐字节相同，没有丢语句。手写 DDL 与降级：`orch_binding`
由 `ORCH_DDL_V7` 的 `CREATE TABLE IF NOT EXISTS` 建立，所以 `ORCHESTRATION_V5_DOWNGRADE` 先 `DROP TABLE orch_binding` 后
重跑仍能得到 V21 的源表；`orch_p_turn.discarded_at` 仍在降级里删掉；`host-process-handoff-cursor.test.ts` 的绑定表自带
`is_current`。`codex-client-pool.ts` 与 B registry 的接法未受影响（见下）。

## `is_current` 语义：倒回与交接游标取当前原生 id

B 的 C4 让一个对话拥有多个原生 id，`is_current = 1` 指明宿主续接哪个，旧行留着供扫描与墓碑使用。本路原来按 App 账本的
`binding.nativeSessionId` 取 id，账本里可能还是上一次倒回前的旧 id。现在 `planNativeRewind` 与
`correctSessionHandoffCursor` 都先读 `readBoundNativeSession`（`is_current = 1 AND deleted_at IS NULL AND native_id <>
session_key`，多于一行不猜），账本与 catalog 只作回退。同样的 id 依次用于归档读、Provider 请求、归档丢弃与游标校正，
一次倒回只有一个 id。

用例从 daemon 入口 `requestNativeRewind` 进（`rewind-native.test.ts`）：先绑 `native-1`，再绑 `native-2` 让 `is_current`
翻到新 id（账本仍写旧 id），倒回后 Provider 收到 `native-2`、游标落在 `native-2`、旧 id 的游标为空。**负向对照**：只回退
这两处取 id 的实现 → 红为 `expected { externalSessionId: 'native-1', …(3) } to match object { externalSessionId: 'native-2' }`。

## `codex-client-pool.ts`：倒回接在 B 的注册表上（第三轮，仍然有效）

- **找持有者**：先看池内加载状态（`hasLoadedThread`），未命中再向各 client 发 `thread/read` 确认并跳过 `notLoaded`。
- **回退期间占住会话**：`registry.begin(entry)` 标忙并清空闲计时器，空闲释放不会在回退中途关进程。
- **结束后重新计时**：`registry.settle(entry, { reusable: true })`，空闲窗口从回退结束那一刻重新开始。
- `recordNativeSession` 改用 `registry.noteNativeSessionId`，与 B 的记录口径一致；`settle` 有身份守卫，`release` 有
  generation 守卫。

测试 `src/main/providers/codex-client-pool.test.ts` › `G6: keeps the session alive while a rewind runs on it, then restarts
the idle clock`；去掉 `registry.begin` 即红（`['idle']` 提前出现）。

## 合并后验收

详细表与失败处理见 [W28-C.md](W28-C.md#全量验收最终-sha)。要点：`typecheck` 通过、`main-import-boundary --strict`
`reachable=192`、IPC 矩阵 200 通道重生成无 diff、全量 vitest **7250 通过 / 11 跳过**、`test:shell` PASS、
`design:audit` 无发现、`swift test` 122/0、`xcodebuild` `BUILD SUCCEEDED`、真实 Codex `REWIND_SMOKE=passed`
（`sameProcessForRewind: true`）。

两项未过，都在报告里写明原因：`pack:artifact` 因 SSH 会话拿不到登录钥匙串卡在 `codesign`
（`errSecInternalComponent`，证书本身在），`smoke:electron` 因此未跑；开发版 `--dev` 与 `--dev-steer-only` 在
`origin/main` `81eae4e4` 上用其自身构建复现同样两条失败，属既有红灯。