# W33-D 任务提示词（Qoder 首次输出变慢定位与优化）

下面一行起是 `/goal` 正文，不超过 4000 字符（Python `len()` 统计）。

/goal W33-D：定位并优化 Qoder 带上内置 MCP 工具清单后首次输出变慢约 4.8 秒的问题。

背景：W33-B 的 O2 实测（PR #312 报告与 `evidence-W33-B-969298f7`）显示，Qoder 带上工具清单后首字从 6.28 秒涨到 11.04 秒（+4.8 秒），增量全部落在 `providerStart` 到 `firstOutput` 之间，但目前缺少 MCP 连接与初始化的拆解打点。

并行边界：本任务与 W33-C（`opencode-*`）、W33-E（侧栏/标题/edge 测试）、W34（游标 V26 / ADR 014）并行。
- 你独占：`src/main/providers/qoder-*.ts` 及其测试。
- 不碰 `opencode-*.ts`、不碰 `schema.ts`（不要做 DB 迁移）、不碰 `conversation-*.ts`、不碰 `orchestration-catalog-access.ts`、不碰 Claude。
- 从最新 `origin/main` 新开 worktree 与分支 `exec/W33-D`。

第一阶段：补拆解打点并定位（先取证再优化）
1. 在 `SCRY_RUN_TIMING=1` 路径下，给 Qoder 的 `providerStart → firstOutput` 补细粒度分段计时（默认关闭、零额外常驻开销，不改变现有日志字段兼容性）：
   - 至少拆出：Qoder 子进程启动 / MCP 配置文件写入、MCP 握手与 `tools/list` 完成、会话/提示词发出、首段模型输出（`firstOutput`）。
   - 同时对照 daemon 侧 MCP 端点收到 `initialize` / `tools/list` 的时间戳，区分耗时在 Qoder CLI 内部、MCP 连接建立、工具清单传输、还是模型首字推理。
2. 拿 `MEASURING` 锁，在隔离 HOME + `SCRY_RUN_TIMING=1` 下，交替跑 3 轮「不带内置 MCP（或基线对照）vs 带内置 MCP」，记录每段中位数、波动范围和系统 1m 负载（< 1.5×核数）。
3. 根据实测决定后续：
   - 如果 +4.8 秒里 **Scry 侧可控部分 ≥ 1.5 秒**（例如多余重启、重复探测、串行阻塞、配置/连接路径可优化）：进入第二阶段优化。
   - 如果拆解证明 **主要耗时在 Qoder CLI 内部或云端模型处理工具 schema**，Scry 侧可控部分 < 1.5 秒：保留低开销分段打点与测试，在报告里给完整分段数据和证据即可，不要为了凑数字做破坏性 hack 或删减工具能力。

第二阶段（仅当 Scry 侧可控耗时 ≥ 1.5 秒时）：实现优化
- 每个改动先写会失败的测试，再修；不削弱工具归属、凭据撤销、argv 无凭据、跨工作区隔离或工具清单能力。
- 拿 `MEASURING` 锁与 `origin/main` 交替各跑 3 轮（A/B/A/B，附 1m 负载），用同一口径证明 `providerStart → firstOutput` 与子阶段耗时真实下降。

真机验收（全自动跑完，不请维护者手动操作，中途不停顿请示）：
- test 实例带 `SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`（严禁建临时钥匙串或改默认钥匙串；报告注明未覆盖正式安装钥匙串路径）。需 UI 操作用 `--remote-debugging-port` 加 CDP，无需测原生文件夹框时预置隔离 `userData/projects.json`。
- Q1：Qoder 真实轮次带内置 MCP，记录完整分段计时表（交替 3 轮，附负载与 `SCRY_RUN_TIMING=1` 原始 NDJSON）。
- Q2：Qoder 真实调用 `scry_capabilities` 与 `scry_session_list` 成功，daemon 日志归属正确，无凭据/路径泄漏。
- 证据传草稿 release `evidence-W33-D-<SHA8>`（含分段 JSON、原始日志、关键截图），不发布、不打 tag。

约束：
- 不碰真实 `~/.scry`、`com.scry.daemon`、日常 App；不用 `--no-sandbox`、`pkill`、`killall`、osascript；不动系统设置和钥匙串。
- 不 rebase、不强推、不合并、不 approve；同步 main 只用 merge。
- 不放宽阈值与断言；提交/PR/代码不写模型名称；每个文件 < 20,000 字节；边界可达模块 ≤ 192；长跑/测量前拿 `MEASURING` 锁并及时释放。
- 提交身份：`git -c user.name=bingjiang0611 -c user.email=307659028+bingjiang0611@users.noreply.github.com commit`。

交付：
- PR 与报告 `docs/plans/remote-runtime-v2/handoff/reports/W33-D.md`（首行「状态：待核验」），写清分段诊断表、根因归属（Scry 侧 vs Qoder/模型侧）、优化前后 A/B 数据、门禁与 CI run 编号、可达模块数、未验证项。
- 回报前跑完 `typecheck`、`build`、`check:*`、全量 `test:unit`，确认必需 CI（node、unit 1–4、unit-coverage、daemon-orchestration）全绿后再一次性回报。
