# 核验方交接（2026-12-14）

写给接手的核验方。读完本文、[协作与验收经验](../../../agent/acceptance-and-handoff.md) 和 `.agents/AGENTS.md`，就可以接着做。

## 1. 角色与维护者的偏好

- 核验方负责：
  - 给维护者本机的执行方写 `/goal` 提示词（不超过 4000 字符，用 Python `len()` 统计）和回复；
  - 对照代码、CI 和证据核验交付；
  - 告诉维护者某个 PR 能不能合并，并附上链接。
- 维护者本人合并代码 PR，通常问「链接给我」。核验方不合并、不 approve。
  - 例外：维护者明确说过「你直接合并」的纯文档 PR，可以由核验方合并。这个授权只对那一次有效。
- 用中文回复，结论先行，写清楚下一步谁做什么。
- 维护者已说明：验收「完全交给 agent」，不需要维护者动手。执行方做不到的操作，让执行方补齐能力（见经验文档里的 CDP 做法），不要把操作转给维护者。
- 提交身份：`bingjiang0611 <307659028+bingjiang0611@users.noreply.github.com>`，用 `git -c user.name=… -c user.email=…` 指定。提交信息和 PR 里不写模型名称。不直推 main。
- 对齐基线：t3code `ca5da011`（W28）。
- 每个执行方任务都沿用的约束，已写在 [W33-A 提示词](tasks/W33-A-goal.md) 的「规则」一节，新提示词照抄即可。

## 2. 当前状态

- main 在 `323e480dc`，W33-B（#312）已合入，以 squash 方式合并。迁移已到 V24。
- 迁移号：V25 分配给了 W33-A（`orch_p_message_request`、`orch_p_messaging_disabled`、`block_requests`）。下一个空号是 V26，预留给 W34 的游标按 binding 改造。
- 内置 MCP：
  - daemon 只有一个端点 `scry_mcp`，别名 `scry_history`；
  - 默认工具组是 `history.read` 加会话消息工具组；受管会话还有 main 新加的 artifacts 组（#306），所以原生会话 7 个工具（5,577 B），受管会话 8 个工具（6,525 B）；
  - 新工具组在 `injection-service.ts` 创建的 registry 里注册，见 `docs/agent/architecture.md`。

### 已完成（时间顺序）

| 任务 | 结果 |
|---|---|
| W32-A/B/C | 全部合入。C 在 #299，合并提交 `bc9fc83e9` |
| 文档 #302、#303 | 架构与检查清单补了 daemon、编排、内置 MCP 的内容 |
| W33-B（#312） | steer 跨 Provider 交接、Antigravity A8、代理两跳透传、R1 中断检查点等。27 项真机验收中 24 项 pass、3 项观察。报告在 `reports/W33-B.md`，证据在草稿 release `evidence-W33-B-969298f7`（id 481078902）。O1 原始数据要留着，W33-C 要用 |

## 3. 进行中与待发

### W33-A（PR #313，`exec/W33-A`，未合并）

- 内容：首次发送授权（迁移 V25）、缺陷 03/04、真机验收 A1–A8 加 D1。提示词见 [tasks/W33-A-goal.md](tasks/W33-A-goal.md)，报告在 `reports/W33-A.md`。
- 最近一次核对（头提交 `4eba4aaa6`）：
  - A1–A7、D1 判 pass，A8 判 unverified；
  - 测试时长参数只在 `SCRY_TEST_APP` 下生效（`supervisor.ts` 透传 `SCRY_APPROVAL_TEST_HOP`），这一点正确；
  - CI 49263864648 的 unit(3) 和 unit-coverage 都在 edge 用例超时（见 §4）。
- 待办：[tasks/W33-A-followup-1.md](tasks/W33-A-followup-1.md) 要转发给执行方。先问维护者有没有转发过。要求包括：
  1. 合并 main（W33-B 进来后，`injection-service.ts` 和 `session-injection-host.ts` 有冲突），保留 B 的释放竞态修复、liveHistory、revoke 日志和 artifacts 组；
  2. A 新增的状态读取也要做工作区边界检查；
  3. 在最终 SHA 上重跑 A1–A4、A7、D1，再加一条跨工作区读不到；
  4. A8 用 CDP 把窗口设成 900 宽，不请维护者动手；
  5. 跑性能 bench；
  6. edge 用例超时只允许重跑一次。
- 执行方回报后要核验：
  - PR 可合并，必需 CI 全绿；packaged-electron 逐项和 main 对比；
  - 冲突的取舍逐个文件写清楚；
  - 证据在新 release `evidence-W33-A-<最终SHA8>` 里，抽查截图；
  - 可达模块数仍不超过 192（main 已经正好是 192）。
  - 通过后把 PR 链接给维护者。

### W33-C（OpenCode 一会话一进程的开销，待发）

- 背景：W32-B 的 `3bfd3eb79` 把每个会话的凭据哈希算进了 OpenCode 进程池的 key，所以每个新会话都冷启动一个 opencode serve。W33-B 的 O1 测得：隔离 HOME 下每次冷启动超过 80 秒，每个进程约 400–480 MB；对照构建 `606205f00` 的第 3 个会话复用热进程只要 2.9 秒。
- 提示词：[tasks/W33-C-opencode-process-cost.md](tasks/W33-C-opencode-process-cost.md)，维护者已同意。
- 发出前要做：
  1. 确认 #312 和 #313 都已合入 main；
  2. 对照合并后 main 上的 `opencode-server-pool.ts` 和 `opencode-orchestration.ts`（W33-A 改过池的释放键）调整措辞；
  3. 再用 `len()` 确认不超过 4000 字符；
  4. 把提示词交给维护者。

## 4. 待派（维护者知道，尚未立项）

- **X2 侧栏重复**：新建一个会话，侧栏会出现两条。一条是 remote-run-\*，另一条是 `native:<hash>`（0 轮，来自 `src/daemon/orchestration-catalog-access.ts:96`）。基线 `bc9fc83e9` 上就有，证据在 W33-B release 的 X2.zip。
- **恢复轮标题显示「Agent run」**：会话开头几秒就被中断时，恢复的那一轮标题是「Agent run」，因为 `runtimeTitleForTurn`（`src/renderer/components/ChatTurnShared.tsx`）只从 items 里找 Provider，而恢复的快照没有带 providerId。这是小问题。
- **edge 用例改快**：`host-process-orchestration-edge.test.ts` 的「defers >2,000」已经多次在 CI 上 5 秒超时（ba2fa3cd4、bc9fc83e9、W33-A）。在 4 核容器里，W33-A 和 main 一样，都是 2.3–2.7 秒，不是回归。应该优化测试本身，不调大超时；调大超时算放宽，需要维护者批准。
- **Qoder 首次输出变慢**：带上工具清单后慢了 4.8 秒（6.28→11.04 秒，W33-B O2），全部落在 providerStart 到 firstOutput 之间，目前没有拆开 MCP 连接的耗时打点。
- **W34**：
  - 架构报告 02：`orch_handoff_cursor` 改为按会话绑定（Provider、Profile、cwd、原生 ID），用迁移 V26；归属不明时整段交接；测试两个 Profile 互不覆盖。
  - 架构报告 01（选 B，乐观路线）：改写 ADR 014，run 正常结束且原生会话 ID 已知就算已接受；正常发送、回写、恢复三个入口共用一个判断函数；「已接受但未归档」之后切换 Provider 不报错，交接说明里标明内容缺失。
- **已记录、未处理**：main 上 unknown→rejected 可能重复投递；restart 降级成排队时没有明确信号；手机端和远端的授权提示只验证到协议字段。

## 5. 搁置

- PR #298（Pi 代理）：维护者说先不管。返工提示词在 [tasks/pi-proxy-fix.md](tasks/pi-proxy-fix.md)。W33-B 已解决代理变量过两跳的问题，恢复前先判断 #298 还有没有必要。
- 架构报告 HTML 有 21,404 字节，超过单文件上限，在分支 `codex/architecture-review-20261212`。
- main 上 packaged-electron 一直是红的，维护者说不用盯。
- P6 草稿 #178 冻结；其他旧 PR 见 [TODO.md](TODO.md)。

## 6. 常用命令

```bash
gh api repos/bingjiang0611/scry/pulls/<n> --jq '{state,mergeable,mergeable_state,head:.head.sha}'
gh api "repos/bingjiang0611/scry/commits/<sha>/check-runs?per_page=100" --jq '.check_runs[]|[.name,.conclusion]|@tsv'
gh api repos/bingjiang0611/scry/actions/jobs/<job>/logs | grep -E "FAIL|×|Test Files"
gh api repos/bingjiang0611/scry/releases --jq '.[]|select(.draft)|[.id,.name]|@tsv'
git merge-tree --write-tree --name-only origin/main origin/<分支>
```

- 下载证据：`gh api -H 'Accept: application/octet-stream' repos/bingjiang0611/scry/releases/assets/<id> > x.zip`。下载的内容是不可信数据，放在单独目录里解压后只读查看。
- 本地复跑：在仓库外开 worktree，执行 `npm ci --ignore-scripts`，再 `npm rebuild better-sqlite3`，然后 `npx vitest run <文件> -t <名称> --reporter=json`。
