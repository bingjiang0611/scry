# W33-E 任务提示词（X2 侧栏重复、恢复轮标题与 edge 用例提速）

下面一行起是 `/goal` 正文，不超过 4000 字符（Python `len()` 统计）。

/goal W33-E：解决三项独立的低冲突问题——X2 侧栏新建会话重复显示、恢复轮标题退化为「Agent run」、以及 `host-process-orchestration-edge.test.ts` 超时用例提速。

并行边界：本任务与 W33-C（`opencode-*`）、W33-D（`qoder-*`）、W34（游标 V26 / ADR 014）并行。
- 你独占：
  1. X2：`src/daemon/orchestration-catalog-access.ts` 及对应侧栏/目录投影与测试；
  2. 标题：`src/renderer/components/ChatTurnShared.tsx`、`src/main/trace-turn-progress.ts`、`src/main/bootstrap/run-checkpoint.ts`、`src/main/bootstrap/daemon-run-surface.ts` 及对应测试；
  3. edge 用例：`src/daemon/host-process-orchestration-edge.test.ts`（及仅限该路径的测试构造/导入热路径，不改表结构）。
- 不碰 `opencode-*.ts`、`qoder-*.ts`、`schema.ts`（不做 DB 迁移）、`conversation-*.ts`、`provider-session-records.ts`、`docs/adr/014-*`。
- 从最新 `origin/main` 新开 worktree 与分支 `exec/W33-E`。

任务一：修复 X2 侧栏同一会话出现两条
- 现象（基线 `bc9fc83e9` 已有，证据见 W33-B release 的 `X2.zip`）：新建一个会话后，侧栏会出现两条——一条是 `remote-run-*`，另一条是 0 轮的 `native:<hash>`（见 `src/daemon/orchestration-catalog-access.ts` 的 `appOwnedSessionKey` / `projectAppSession` 及会话创建/adopt 同步路径）。
- 要求：追到产生两条 projection row 或未合并/未去重的最早根因，根治整类问题；先写修复前会失败的测试，再修复。验证新建会话、多轮续聊、adopt、归档/删除、刷新重载后侧栏都只显示一条且不丢轮次。

任务二：修复恢复轮标题显示「Agent run」
- 现象：会话开头几秒就被中断（如 kill daemon），重启恢复的那一轮标题显示「Agent run」，因为 `runtimeTitleForTurn`（`src/renderer/components/ChatTurnShared.tsx`）从 `turn.items` 找 `providerId`/`runtimeProvider`，而恢复出来的快照事件没有带上 `providerId`。
- 要求：检查 `run-checkpoint.ts` / `trace-turn-progress.ts` / `daemon-run-surface.ts` 与 `ChatTurnShared.tsx`，在恢复快照落盘与读取链路保留真实 `providerId`（同时兼顾已落盘旧快照的合理回退），不伪造未知 Provider。先写修复前会失败的测试，再修复。

任务三：提速 `host-process-orchestration-edge.test.ts` 的「defers >2,000」用例
- 现象：该用例（`src/daemon/host-process-orchestration-edge.test.ts:303`）在 4 核 CI 容器与本地约 2.3–2.7 秒，已多次撞 5 秒超时（ba2fa3cd4、bc9fc83e9、W33-A）。
- 要求：
  - **严禁调大 5 秒超时、严禁跳过或削弱断言**（仍须真实测「>2,000 条历史终态记录延后到 `openLocalChannel` 之后后台导入，同时孤儿活跃 run 在 socket 打开前精确恢复」）。
  - Profile 找出真实慢点（如 2,050 条同步构造/落盘/逐条事务或测试环境初始化开销），只做不削弱覆盖语义的提速，让该单例在本地与 `origin/main` 交替各跑 3 轮（拿 `MEASURING` 锁，附负载）稳定显著低于 1.5 秒（或说明实测瓶颈与下界）。

真机验收（全自动跑完，不请维护者手动操作，中途不停顿请示）：
- test 实例带 `SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`（严禁建临时钥匙串或改默认钥匙串；报告注明未覆盖钥匙串路径）；用 `--remote-debugging-port` 加 CDP 驱动，预置隔离 `userData/projects.json`。
- E1★（录屏+截图）：新建 Codex 会话发 2 轮，检查侧栏全程只有 1 条该会话，无 0 轮重复 `native:<hash>` 行；重启 App 后仍只有 1 条。
- E2★（录屏+截图）：新建会话发出后几秒内按 PID 终止本次测试 daemon，重启恢复后，该被中断轮次的标题显示真实 Provider 名（如 `Codex`），不再显示 `Agent run`。
- 证据上传草稿 release `evidence-W33-E-<SHA8>`，不发布、不打 tag。

约束：
- 不碰真实 `~/.scry`、`com.scry.daemon`、日常 App；不用 `--no-sandbox`、`pkill`、`killall`、osascript；不动系统设置和钥匙串。
- 不 rebase、不强推、不合并、不 approve；同步 main 只用 merge；不放宽阈值和断言；提交/PR/代码不写模型名称。
- 每个文件 < 20,000 字节；边界可达模块 ≤ 192；全量测试与性能对比前拿 `MEASURING` 锁并及时释放。
- 提交身份：`git -c user.name=bingjiang0611 -c user.email=307659028+bingjiang0611@users.noreply.github.com commit`。

交付：
- PR 与报告 `docs/plans/remote-runtime-v2/handoff/reports/W33-E.md`（首行「状态：待核验」），含三项根因与先红后绿证据、edge 用例与 main 交替 3 轮耗时表、E1/E2 证据、CI run 编号、可达模块数、未验证项。
- 回报前跑完 `typecheck`、`build`、`check:*`、全量 `test:unit`，确认必需 CI（node、unit 1–4、unit-coverage、daemon-orchestration）全绿后再一次性回报。
