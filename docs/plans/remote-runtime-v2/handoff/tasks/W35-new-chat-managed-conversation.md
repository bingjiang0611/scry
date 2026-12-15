# W35 任务提示词（新建会话统一走受管对话，打通 Artifacts 开箱即用）

下面一行起是 `/goal` 正文，不超过 4000 字符（Python `len()` 统计）。

/goal W35：把本机「新建会话」的首轮发送统一接到受管会话（`Conversation` / `conversations.create` + `conversation:send`），停止产生新的旧式 App 会话，让新建会话天然获得 `scry_artifact_publish` 与右侧 Artifacts 面板能力；旧式 `app-sessions.json` 会话保留历史读回与按需 adopt（留待 W36 清存量后删除）。

背景与根因：
- 后端与 Preload 已有 `ConversationService.create(cwd)` / `window.scry.conversations.create` 与 `conversation:send`，但前端点击「新建会话」（`src/renderer/app-session-actions.ts`）仍切到 `view === 'chat'`，首轮发送（`src/renderer/hooks/useAppPromptStart.ts`）仍走旧 `agent:start`，导致新会话 `conversation_id = NULL`。
- 目前整个前端只有中途切换 Provider（`src/renderer/app-view.tsx` 的 `selectChatAgent`）才会 adopt 成 `view === 'conversation'`；而 Artifacts（`injection-service.ts`、`agent-policy.ts`、`artifact-store.ts`、`app-shell.tsx`）全部只对受管会话开放，导致所有正常新建会话都拿不到 `scry_artifact_publish`，右侧 Artifacts 面板显示「请先打开本机托管会话」。

范围与设计要求：
1. **空白草稿不提前落盘**：点击「新建会话」或切换项目时，仍保持空白草稿态（不提前调用 `conversations.create` 写空文件，空草稿切目录、切远端、切 Provider/Model/工作区选择行为不变）。
2. **首轮发送统一建受管会话**：
   - 在本机空白新建会话（`expectedExternalSessionId === null`、非 `remote`）真正发出第一条消息时，走受管会话创建与发送（`conversations.create(targetCwd)` + `conversations.send(...)`，或统一封装到主进程/前端单一入口），迁移草稿/右侧面板状态（`migrateRightSurface`）与模型记忆（`rememberSessionModel`），切换到 `view === 'conversation'` 并绑定 `logicalConversation`。
   - **工作区 / Worktree 选择首轮发送**：如果用户在空白草稿选了新建/切换 worktree（`workspaceForFirstSend` 返回 `workspace`），不能丢掉该能力——先按既有幂等/回执机制准备目标 `cwd`，再在目标 `cwd` 创建并发送受管会话（或显式设计好单一原子边界并补测试），绝不悄悄退回旧式 `agent:start` 造 `conversation_id = NULL` 会话。
   - **失败与幂等**：如果 `create` 后首次 `send` 被拒/失败，不丢失用户草稿；不产生无法发送或幽灵空会话残留；遵循 ADR 014 与 W34 的投递状态契约（不把未知结果误当 `not_sent` 重发）。
3. **功能齐平检查（逐项核对并补测试）**：
   - 新建受管会话默认拿到 `artifacts` 工具组（`scry_artifact_publish`）且右侧 Artifacts 面板可列出/预览已发布作品；
   - 首轮 Model、Effort、PermissionMode、附件、停止、队列/Steer 与原新建会话齐平；
   - 右侧 Agents 协作树与跨会话消息（`useSessionCollaboration` / `AgentsSurface`，PR #322）在新建受管会话中正常工作；
   - 侧栏只显示 1 条该会话（不出现 X2 重复行，刷新/重启后仍为 1 条受管会话）；
   - 存量旧 `app-sessions.json` 会话与 `view === 'remote'` 远端会话不受破坏，仍可正常打开、续聊和按需 adopt。
4. **先红后绿**：针对上述每项关键路径（新建首轮进受管会话、空草稿不落盘、worktree 首轮发送、失败保草稿、MCP 注入含 `scry_artifact_publish`、侧栏单行）先写失败测试再实现。

真机验收（W33-evidence 标准；全自动跑完，不请维护者手动操作，中途不停顿请示）：
- test 实例带 `SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`（严禁建临时钥匙串或改默认钥匙串；报告注明未覆盖正式钥匙串路径）；用 `--remote-debugging-port` 加 CDP 驱动，无需测原生文件夹框时预置隔离 `userData/projects.json`。每场景结束按 PID 清理自己启动的 Electron 与 test daemon，防 OOM。
- A1★（录屏/帧序列 + 截图）：干净实例点击「新建会话」→ 发送一条让 Codex/Pi 用 `scry_artifact_publish` 发布简单 HTML 设计稿的提示词 → 验证：
  1. daemon 日志与 SQLite 确认该会话为受管会话（`conversation_id` 非空，MCP 工具列表含 `scry_artifact_publish`）；
  2. 模型真实调用 `scry_artifact_publish` 成功落盘；
  3. 右侧 Artifacts 面板直接展示并可预览该设计稿（不再显示「请先打开本机托管会话」）；
  4. 侧栏全程只有 1 条会话，重启 App 后会话与 Artifacts 均完好。
- A2：点「新建会话」但不发送（或切项目后再切回），确认 `conversations/` 目录未生成空会话文件。
- A3：在新建受管会话上发第 2 轮（续聊 + 切换另一个 Provider 或核对右侧 Agents 协作树），确认不报错、不丢历史。
- 证据上传草稿 release `evidence-W35-<SHA8>`，不发布、不打 tag。

约束：
- 从最新 `origin/main` 新开 worktree 与分支 `exec/W35`；不直推 main、不 rebase、不强推、不合并、不 approve；同步 main 只用 merge。
- 默认不做 DB 迁移；确需迁移先停下来找核验方分配编号（下一个空号 **V27**）。
- 不碰真实 `~/.scry`、`com.scry.daemon`、日常 App；不用 `--no-sandbox`、`pkill`、`killall`、osascript；不动系统设置和钥匙串；不放宽阈值与断言；提交/PR/代码不写模型名称；每个改动文件 < 20,000 字节；边界可达模块 ≤ 192；全量测试前拿 `MEASURING` 锁（若跑完 Electron 后 Node 单测报 `better-sqlite3` ABI 不匹配，先 `npm rebuild better-sqlite3 node-pty`）。
- 提交身份：`git -c user.name=bingjiang0611 -c user.email=307659028+bingjiang0611@users.noreply.github.com commit`。

交付：
- PR 与报告 `docs/plans/remote-runtime-v2/handoff/reports/W35.md`（首行「状态：待核验」），含设计说明、worktree 首轮处理方式、功能齐平自查表、先红后绿清单、A1–A3 证据、CI run 编号、可达模块数、未验证项。
- 回报前跑完 `typecheck`、`build`、`check:*`、全量 `test:unit`，确认必需 CI（node、unit 1–4、unit-coverage、daemon-orchestration）全绿后再一次性回报。
