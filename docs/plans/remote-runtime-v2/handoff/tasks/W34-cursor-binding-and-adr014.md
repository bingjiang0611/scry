# W34 任务提示词（交接游标按会话绑定 V26 + 乐观已接受路线 ADR 014）

下面一行起是 `/goal` 正文，不超过 4000 字符（Python `len()` 统计）。

/goal W34：完成两项编排与会话核心改造——交接游标改为按会话绑定（分配迁移号 V26），以及按方案 B（乐观路线）改写 ADR 014 与「已接受」判定。

并行边界：本任务与 W33-C（`opencode-*`）、W33-D（`qoder-*`）、W33-E（侧栏重复/恢复标题/edge 用例）并行。
- **迁移号独占**：核验方正式分配 **V26** 给本任务（`ORCHESTRATION_SCHEMA_VERSION = 26`）；不要占 V27。
- 你独占：`src/host-runtime/orchestration/schema.ts`（V26 及降级处理 `src/daemon/orchestration-v5-downgrade.ts`）、`src/host-runtime/orchestration/provider-session-records.ts`、`src/host-runtime/orchestration/native-session-bindings.ts`、`src/daemon/provider-background-loss-note.ts`、`src/main/conversation-*.ts`、`docs/adr/014-conversation-ownership-and-side-chat.md` 及对应测试。
- 不碰 `opencode-*.ts`、`qoder-*.ts`、`orchestration-catalog-access.ts`、`ChatTurnShared.tsx`、`run-checkpoint.ts`、`host-process-orchestration-edge.test.ts`、Claude。
- 从最新 `origin/main` 新开 worktree 与分支 `exec/W34`。

任务一：架构报告 02 — `orch_handoff_cursor` 改为按会话绑定（迁移 V26）
- 现状问题：当前 `orch_handoff_cursor` 主键只有 `(provider, native_session_id)`，同 Provider 不同 Profile 或不同工作区可能互相覆盖，且旧行可能缺少明确归属。
- 要求：
  1. 用迁移 **V26** 重构 `orch_handoff_cursor`，按会话绑定键 `(provider, profile, cwd, native_session_id)`（注意 SQLite 对 NULL `profile` 的主键/唯一语义，用规范化非空键如 `''` 或等价明确编码，并在 schema/读写函数单一来源统一处理）；同步更新降级/清理脚本与迁移阶梯测试（覆盖 V25→V26 升级及已有旧数据的处理）。
  2. 旧数据或运行时遇到归属不明（例如迁移前旧行缺少 profile/cwd 无法证明归属当前 binding）时，保守退回**整段交接**，绝不误跳轮次。
  3. 倒回/回滚与背景丢失通知（`provider-background-loss-note.ts`）同步适配新主键，不残留旧 `(provider, native_session_id)` 假定。
  4. 先红后绿测试：覆盖同一 Provider + 同一原生会话 ID（或同会话切换）下**两个不同 Profile 互不覆盖**、不同 `cwd` 互不串用、归属不明退回整段交接、以及 V25→V26 迁移。

任务二：架构报告 01（选 B，乐观路线）— 改写 ADR 014 与统一「已接受」判定
- 目标：修正旧规则把「run 正常结束但归档未拿到输入回执」一律标成 `unknown` 阻塞后续切 Provider 的过严行为，同时保持证据诚实（不把未归档伪装成已读到正文）。
- 要求：
  1. 改写 `docs/adr/014-conversation-ownership-and-side-chat.md`（同步检查 `docs/agent/architecture.md` 如有直接冲突措辞）：明确方案 B 规则——run 正常结束且原生会话 ID 已知即判定为「已接受（accepted）」，区分「已归档正文」与「已接受但未归档（内容缺失）」。
  2. 抽出**单一纯函数**统一判定逻辑，由**正常发送、回写、恢复三个入口**共用，杜绝三处各写一套 `if/else`。
  3. 当历史中存在「已接受但未归档」的轮次时，后续切换 Provider **不报错阻断**，而在交接说明中明确标明该轮内容缺失（诚实表达证据缺口，不编造文本）。
  4. 仍保持：run 未正常结束或原生会话 ID 未知的未收敛提交，不误判为 `accepted`、不静默自动重发。
  5. 先红后绿测试：覆盖三个入口的一致判定、「已接受但未归档」后切 Provider 成功且交接说明含缺失标注、以及未结束/无 nativeSessionId 仍保守拒绝的负例。

验收与门禁（全自动，不请维护者手动操作，中途不停顿请示）：
- 若需真机验证交接链路，test 实例带 `SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1` 与 `--remote-debugging-port` 加 CDP（严禁动钥匙串），证据传草稿 release `evidence-W34-<SHA8>`；若以完整真实 SQLite 迁移 + 编排/会话集成测试为主，也在报告里如实区分已验与真机未验项，至少跑 1 条真实 test 实例多 Profile/切 Provider 交接或说明受限原因。
- 约束：不碰真实 `~/.scry`、`com.scry.daemon`、日常 App；不用 `--no-sandbox`、`pkill`、`killall`、osascript；不 rebase、不强推、不合并、不 approve；同步 main 只用 merge；不放宽阈值与断言；提交/PR/代码不写模型名称；每个改动文件 < 20,000 字节；边界可达模块 ≤ 192；全量测试/测量前拿 `MEASURING` 锁并及时释放。
- 提交身份：`git -c user.name=bingjiang0611 -c user.email=307659028+bingjiang0611@users.noreply.github.com commit`。

交付：
- PR 与报告 `docs/plans/remote-runtime-v2/handoff/reports/W34.md`（首行「状态：待核验」），含 V26 迁移说明、ADR 014 修订要点、三入口共享函数位置、先红后绿测试清单、CI run 编号、可达模块数、未验证项。
- 回报前跑完 `typecheck`、`build`、`check:*`、全量 `test:unit`，确认必需 CI（node、unit 1–4、unit-coverage、daemon-orchestration）全绿后再一次性回报。
