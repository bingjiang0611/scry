# W33-C 任务提示词（已对照 main `b38775ab5` 修订，可派发）

按 [VERIFIER-HANDOFF.md](../VERIFIER-HANDOFF.md) §3 核对完毕。下面一行起是 `/goal` 正文，不超过 4000 字符（Python `len()` 统计）。

/goal W33-C：解决 OpenCode「一会话一进程」带来的启动和内存开销，同时不削弱按会话的工具归属与 adopt 凭据撤销。

背景：W33-B 的 O1 实测（PR #312 报告第 3 节和 O1.zip）：
- `openCodeServerFingerprint`（`src/main/providers/opencode-orchestration.ts`）把每个会话凭据的 SHA-256 算进了进程池 key（`src/main/providers/opencode-server-pool.ts` 的 `managerKey`），所以每个新会话都会冷启动一个 `opencode serve`。
- 隔离 HOME 里每次冷启动超过 80 秒，每个进程常驻约 400–480 MB。
- 对照构建 `606205f00` 共用一个热进程，第 3 个会话首次输出只要 2.9 秒。
- 注意 W33-A（#313，`b38775ab5`）已在 `opencode-server-pool.ts` 新增 `releaseKeys` 映射（`Map<poolKey, () => providerSessionKey>`），用于在池释放时按 adopt 后的最新 `releaseKey()` 撤销凭据。

开工条件：W33-B（#312，`323e480dc`）和 W33-A（#313，`b38775ab5`）均已合并进 main。从最新 `origin/main`（`b38775ab5` 或更新）新开分支 `exec/W33-C`。

第一阶段：只诊断，不改代码
1. 拆解冷启动耗时，至少分开以下几段：
   - 进程启动到开始监听；
   - 配置/插件/依赖的准备；
   - 拉取 models 等网络请求；
   - 连接各个 MCP；
   - 会话就绪；
   - 首次输出。
   分别测两种情况：同一个 HOME 第一次启动，以及之后每个新进程的启动。查清楚哪些工作在每个进程里都要重复做，以及原因（例如每个会话都用新的配置目录，导致插件重装）。
2. 对照本机安装的 opencode 版本的源码或文档，并用临时的 `opencode serve` 实际试验，回答以下几点（每条写明依据）：
   - 运行中能不能动态添加或删除 MCP server；
   - 每次 prompt 能不能限制只启用某些工具；
   - 同一个进程里的不同会话能不能使用不同的 MCP 请求头。
3. 按下面的规则选方案，不需要等我确认：
   - 方案一（同一工作区和配置下共用进程，每个会话用自己的凭据）：只有同时满足三条才能选：
     - 模型看到的工具名不变（仍是 `scry_mcp` 下的 `scry_*`）；
     - 一个会话不可能用另一个会话的凭据调用工具，并有测试证明；
     - `releaseKeys` 不再按单进程 key 互相覆盖：删/释单个会话只撤销该会话 adopt 后的凭据，不影响同进程其他会话。
   - 方案二（保留一会话一进程）：去掉每个进程都要重复做的启动工作，空闲的会话进程快速回收，限制同时存在的 OpenCode 进程数，超出上限时先关闭最久没用的空闲进程，并确保淘汰/回收时仍调用 `releaseKey()` 撤销 adopt 凭据。
   - 两个方案都达不到下面的门槛时，停下来，带着数据报告。

第二阶段：实现。每个修复都要先写一条修复前会失败的测试。
门槛（对照构建 `606205f00`，同一台机器，交替各跑 3 轮，`SCRY_RUN_TIMING=1`）：
- 同一工作区第 2、3 个新会话的首次输出中位数，不超过「对照 ×1.3」和「对照 +3 秒」两者中较大的值；
- 每多一个活跃会话，RSS 增量不超过 200 MB；所有会话空闲后，回收时间不超过你写明的上限，回收后进程数和 RSS 回到对照水平加 200 MB 以内；
- 归属、凭据撤销（含 adopt 后删除与池释放）、argv 中不带凭据、跨工作区隔离，都和现在一样。
达不到就停下来报告，不许调整门槛。

真机验收（W33-evidence 标准；★ 需录屏；全自动跑完，不请维护者手动操作，中途不停顿请示）：
- test 实例启动带 `SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1`（严禁建临时钥匙串或改默认钥匙串；报告注明未覆盖正式安装钥匙串路径）。需点击/组合键/调窗口用 `--remote-debugging-port` 加 CDP，能力不足自己补齐脚本；无需测原生文件夹框时可预置隔离 `userData/projects.json` 并注明。
- C1★：同一工作区连开 3 个会话，记录首次输出和 RSS（对照交替各 3 轮）；
- C2★：两个会话并发调用 `scry_capabilities` 和 `scry_session_list`，daemon 日志里的调用方会话都正确；
- C3：删除会话后凭据被撤销（adopt 后亦然）、`daemon.mcp-revoke` 无凭据与路径、0600 文件被清理（方案二还要确认进程被回收）；
- C4：开满进程上限后，再看空闲回收后的进程数；
- C5：kill daemon 后，OpenCode 会话的下一轮还能调用工具，`unknown_credential=0`；
- C6：两个工作区的会话互相读不到对方。
证据传到草稿 release `evidence-W33-C-<SHA8>`，不发布，不打 tag。

约束：
- 遵守 AGENTS.md 和 W33 的全部约束：
  - 用测试实例；不碰真实的 `~/.scry`；不读凭据；`opencode.json` 只读；不动系统设置和钥匙串；
  - 不用 `--no-sandbox`、`pkill`、`killall`；不用 osascript；
  - 不 rebase，不强推，不合并，不 approve；同步 main 只能 merge；
  - 不放宽阈值和断言；提交/PR/代码不写模型名称；
  - 不在 `src/shared/` 新增说明性注释；
  - 每个文件小于 20,000 字节；边界可达模块不超过 192；
  - 长跑和测量前先拿到 `MEASURING` 锁，结束释放。
- 默认不改数据库结构；确实需要迁移时，先停下来找核验方分配编号（下一个空号 V26）。
- 不碰 Claude；不改其他 Provider 的进程池。

交付：
- PR 和报告 `docs/plans/remote-runtime-v2/handoff/reports/W33-C.md`（首行写「状态：待核验」），内容包括：诊断结论和依据、所选方案和理由、门槛数据表、各场景判定、CI run 编号、可达模块数、未验证项。
- 报告前先跑完 typecheck、build、check:*、全量 test:unit，确认必需 CI（node、unit 1–4、unit-coverage、daemon-orchestration）全绿后再一次性回报。
