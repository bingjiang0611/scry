状态：待核验

# W28-C 集成检查（A/B/C 合并树）

主报告见 [W28-C.md](W28-C.md)；逐项细节见 [W28-C-evidence.md](W28-C-evidence.md)。

第一轮结束时两路都还是「进行中」，本节当时留空。第二轮收尾时两路都已是「待核验」，两路都未在本路之后有新提交，
所以由本路执行。本地临时 worktree `/Users/bingjiang/work/scry-W28-integrate`（分支 `w28-integrate-local`，**未推送**），
从 `origin/exec/W25` `b4685f1d` 依次 merge `origin/exec/W28-A`、`origin/exec/W28-B`、`origin/exec/W28-C`。

### 冲突与处理

| 冲突 | 处理 |
|---|---|
| `orchestration/schema.ts` 迁移撞号 | A 已占用 `ORCH_DDL_V19`（`orch_provider_session.generation`），本路的 `discarded_at` 顺延为 `V20`，`ORCHESTRATION_SCHEMA_VERSION` 19 → 20 |
| `orchestrator/orchestrator.ts` import 段 | 两边的 `decide*` 都保留（A 的 `decideSessionMetadata` + 本路 `decideRunRewind`） |
| `ChatTurnAssistant.test.tsx` 测试块 | 两边的用例都保留（A 的 resume fallback 说明 + 本路的重倒回入口三条），import 合并 |
| `daemon/orchestration-catalog-scan.test.ts` 用例块 | A 已把同一组 `it.each` 迁到 `orchestration-catalog-scan-ordinal.test.ts`；本路保留 A 的结构，删掉原文件里的重复副本，并把 v5 降级 SQL 换成 `orchestration-v5-downgrade.ts`（含 `discarded_at`） |
| 发送请求契约 `confirmFresh` | **B 的 `dff08a7a` 删掉了 `confirmFresh`**（改为自动开新会话），合并后 A 的 `host-process-handoff-cursor.test.ts` 与本路的冒烟脚本仍带该字段，被 `parseSend` 拒收。集成分支按 B 的契约删除这两处发送字段；A 的报告与用例属对方范围，未改其分支 |

### 集成后验收（全部在合并树上）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `node --experimental-strip-types scripts/main-import-boundary.mjs --strict` | `reachable=192` |
| IPC 矩阵 `--write` | 重新生成后有 diff（三路新通道），属预期；矩阵测试通过 |
| 全量 `npx vitest run` | 1002 文件 / **7194 通过**，9 跳过，2 失败 |
| 上面 2 条失败 | `host-process-orchestration-edge`（>2,000 历史运行）与 `workspace-choices`（1,050 个 git ref）都是 **5000 ms 超时**；当时 load average 11.5（12 核，本机同时在做别的测量）。单文件重跑：14/14 通过 |
| `npm run test:shell` | PASS |
| `npm run design:audit` | `no findings` |
| `npm run check:source-comments -- --base origin/exec/W25` | 通过 |
| 开发版三分片 `--dev` / `--dev-files-only` / `--dev-steer-only` | 全部 exit 0 |
| `npm run pack:artifact`（含 `npm test` + electron-rebuild + electron-builder + `check:packaged-app` + `smoke:electron`） | exit 0，打包产物 `dist/mac-arm64/Scry.app`，桌面远程主机冒烟全部场景通过 |
| `swift test` | 122/122 |
| `xcodebuild -scheme ScryRemote -sdk iphonesimulator build` | `BUILD SUCCEEDED` |

`pack:artifact` 自身的 `npm test` 一关也是绿的，等于合并树上全量单测又跑了一遍（第二次），这一遍没有任何失败，
所以上面那 2 条超时可以判为负载所致，不是代码问题。
