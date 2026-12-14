# W33-A 任务提示词（已发出，2026-12-12）

原样保存发给执行方的 `/goal`，核验 W33-A 时以此为准。

/goal W33-A：会话消息的首次授权流程，以及内置 MCP 的两个缺陷，最后在 test 实例上用 computer use 做真实界面验收。分支 exec/W33-A，不合并。

前提
- #299 已合入 main。
- 开工：`git worktree add ../scry-W33-A -b exec/W33-A origin/main`。
- 再执行 `git checkout origin/claude/w33-acceptance -- docs/plans/remote-runtime-v2/handoff/tasks/W33-evidence.md`，读完后随 PR 一起提交。
- 依据：P6-session-messaging §4.3、§8；`docs/agent/change-checklists.md` 的「编排 / daemon / 内置 MCP 改动」。
- W33-B 同时在改交接（`conversation-*`、steer）和文档，这些不要碰。

1. 首次授权（产品改动）
   现状：没有 grant 时直接返回 `session_message_not_granted`；`SessionMessageGrantDialog` 没有挂载；渲染层没有任何地方调用 `sessionMessagingGrantDecision`。用户没法授权。
   要求：
   - 没有 grant 时的首次发送，改成登记一条待确认请求，原消息随请求一起保存。agent 立刻收到 `awaiting_approval` 和 requestId，不阻塞。同一对会话同时只能有一条待确认请求。
   - 请求经 EventSink 持久化。需要表就用迁移 V25（已分配给你）。10 分钟内没人处理就过期，过期算拒绝。重启后请求照常保留，不自动投递。
   - 桌面 App 在调用方的会话页面弹出确认框；会话没打开时，在会话列表上标「待确认」。
   - 三个选项：「仅这次」只投递这一条；「本会话」先写入 grant 再投递；「拒绝」不投递。投递走 `decide()` 或 delivery gate，hop、上限和 `grant_id` 的规则不变。
   - agent 用 `scry_session_list` 和 `scry_session_read` 能看到请求状态：待确认、已投递、被拒、过期。
   - 手机端和远端只显示「需在桌面确认」，这部分标未验证。
   - 更新 P6 §4.3，写清请求的生命周期。
   负向对照（每条都要先红后绿）：确认前 Y 的轮数不变；拒绝或过期后不投递；重启时还有待确认请求的，不自动投递；伪造的 requestId 被拒绝。
2. 缺陷 04：`src/daemon/mcp/history-snapshots.ts` 的 `keep()` 遇到同一个 runId 重复登记时，会删掉自己刚存的快照。改成同一 runId 不删。补一条「重复登记后仍能读到」的测试，修复前必须是红的。
3. 缺陷 03：`codex-client-pool.ts` 和 `opencode-server-pool.ts` 在 ensure 时把 `releaseKey()` 的结果存成了字符串；`adopt` 改键后，释放用的还是旧键，凭据要等 30 分钟空闲后才失效。改成释放时再读当前键。测试走真实路径：起一轮、adopt 到原生 id、释放，凭据应立即失效（修复前是红的）。
4. 真实界面验收：按 `W33-evidence.md` 执行。在 `SCRY_TEST_APP=1` 加临时 `--user-data-dir` 的 test 实例上，用 computer use 操作 Codex X→Y。每个场景都要截图和 `result.json`；带 ★ 的还要录屏并抽帧。
   - A1 ★ 首次发送弹出确认框，选「本会话」后消息投递；Y 那一轮带 `origin=agent`、`hop=1`，`grant_id` 是新建的那条。
   - A2 ★ 选「仅这次」：这一条投递了，第二次发送又会弹确认。
   - A3 ★ 选「拒绝」：不投递，Y 的轮数不变。
   - A4 ★ 10 分钟不处理就过期，不投递。可以真等满 10 分钟；也可以用只在 `SCRY_TEST_APP=1` 下生效的测试时长参数，记下变量名和值。不新增生产开关。
   - A5 ★ 有待确认请求时，退出 App 再重启：请求还在或已明确过期，不会自动投递。
   - A6 调用方会话没打开时，会话列表上出现「待确认」。
   - A7 ★ 关掉头部开关后，所有授权被撤销，再发送被拒；在列表里单独撤销一条也生效。
   - A8 浅色和深色主题、窗口约 900px 宽时，确认框和头部都不溢出。
   - D1 用真实界面重跑 03：会话 adopt 后删除，日志里立即出现撤销记录。
   证据上传到 GitHub 草稿 release `evidence-W33-A-<SHA前8位>`，不要发布，也不要提交进仓库。

规则
- 每个行为修复都先写一条会失败的测试，测试从真实入口进，并写出负向对照。
- 不放宽门限、断言或超时，不跳过测试；失败最多重跑一次，两次结果都保留。
- `src/shared/` 不新增说明性注释；推送前跑 `npm run check:source-comments -- --base origin/main`。
- 单文件小于 20,000 字节；boundary 可达模块数不超过 192。
- `SCRY_TEST_HOME` 里的凭据不读、不复制。用完 Electron ABI 要恢复。
- 不碰真实 `~/.scry`、`com.scry.daemon` 和日常 App；不用 `--no-sandbox`、`pkill`、`killall`。
- 不 rebase、不 force push、不合并、不 approve。不写模型名称。Claude 不做。
- 全量测试和性能测量前先拿 MEASURING。

验收：在最终 SHA 上跑 typecheck、source-comments、boundary、IPC 矩阵、全量 vitest、test:shell、design:audit、性能门禁。推送后用 `bash scripts/wait-ci.sh` 等 node、unit、unit-coverage、daemon-orchestration 出结论。

交付：报告写到 `docs/plans/remote-runtime-v2/handoff/reports/W33-A.md`，第一行写「状态：待核验」，附上验收表；PR 按模板写；另起一个只读子 agent 评审，只报阻塞项。

回复我：最终 SHA（用 ls-remote 读回）、PR 链接、CI 结论和 run 编号、草稿 release 名称、通过的场景数和未验证项。
