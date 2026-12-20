# 多执行方协作、真机验收与核验：经验

W28 到 W33 期间，维护者本机的执行方负责写代码和做真机验收，云端核验方负责写任务、审代码和证据、判断能否合并。本文记下这一阶段反复出现的问题和有效做法，执行方和核验方开工前都应读一遍。历史协作协议在 [handoff/README.md](../plans/remote-runtime-v2/handoff/README.md)，核验方交接与待排期尾巴见 [VERIFIER-HANDOFF.md](../plans/remote-runtime-v2/handoff/VERIFIER-HANDOFF.md)；凡是与本文冲突的地方，以本文的「现行做法」为准。

## 现行做法（2026-12）

- 一个任务一条分支：`exec/<任务号>`，例如 `exec/W33-A`。每个执行方从最新 main 开自己的 worktree，交付时开 PR。执行方不合并、不 approve、不 rebase、不强推；核验方核验通过后可直接 squash 合并 PR（维护者 2026-12-14 已放开该限制，不再要求维护者手工点击合并），但仍不直推 main、不 rebase、不强推。
- 同步 main 只能用 merge。PR 一旦和 main 冲突（`mergeable_state=dirty`），GitHub 就不会触发 pull_request 类 CI。所以「CI 没出结论」时，先查 PR 是否可合并，再去等 CI。
- 并行的几路任务改到同一个热点文件时（例如 `src/daemon/mcp/injection-service.ts`、`session-injection-host.ts`、各 Provider 的进程池），谁后合并谁解决冲突，并在 PR 里逐个文件写清楚冲突是怎么取舍的。任务单里要先写明哪些文件归哪一路独占。
- 迁移编号由核验方统一分配（例如 V25 给 W33-A），执行方不能自己占号。
- 任务提示词（`/goal`）不超过 4000 个字符。中文字符数用 Python 的 `len()` 统计；C locale 下的 `wc -m` 会算错。

## 真机验收（test 实例）

- 首选 `./bin/scry-dev`（等价于 `npm run --silent devctl --`）。先用 `./bin/scry-dev doctor` 体检；自动化验收用 `./bin/scry-dev app start --provider smoke --home empty`，保留返回的实例 ID，结束用 `./bin/scry-dev app stop <id>`。取证和重启回读见 [verify-scry](../../.agents/skills/verify-scry/SKILL.md#测试环境)。
- CLI 不适用时，底层启动命令：`SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1 HOME="$SCRY_TEST_HOME" npx electron . --user-data-dir="$TMP_USERDATA"`。
  - 不加 `SCRY_DAEMON_CREDENTIAL_PLAINTEXT=1` 时，开发版 Electron 会卡在 `safeStorage.isEncryptionAvailable()` 等钥匙串弹窗，窗口永远不出来，旧构建会报 `daemon_credential_unavailable:unsafe_credential_storage`。
  - 严禁通过创建临时钥匙串或切换默认钥匙串（如 `security default-keychain`）来绕开弹窗：既违反不动系统设置和钥匙串的边界，也可能误改宿主真实用户的默认钥匙串。直接用上面的明文开关即可。
  - 报告里要注明：这样跑没有覆盖正式安装首次启动时访问钥匙串的路径。
- 无需验证「原生文件夹选择对话框」交互本身时，可在隔离 `userData/projects.json` 预置 `[{"cwd":"<工作区绝对路径>","lastOpenedAt":1}]` 实现全自动项目绑定，并在报告里注明未覆盖原生对话框；若任务本身要测选择框交互，先在 `SCRY_TEST_APP=1` 下补齐自动化测试钩子，不转给维护者手动操作。
- 全自动测试应一口气跑完并自查后再回报，不要中途停下来请示琐碎清理项；遇到脚本/CDP 能力缺口就自己补齐脚本继续。
- 多路并行在同一台 Mac 上跑真机验收时，每个场景结束后务必按 PID 清理自己启动的 Electron 与 test daemon，防止孤儿进程堆高内存触发宿主 OOM `SIGKILL`（rc=137，会影响录屏编码或拉起 daemon）；任何时候都不许用 `pkill -f` 代替逐 PID 核实。
- 测删除会话（如 `deleteSession`）前必须先等该轮真正结算（`activeRuns` 清空），否则 `hasActiveSession()` 按设计返回 `active_session` 拒绝删除。
- Node 与 Electron 的原生模块 ABI 不同。优先用 `./bin/scry-dev doctor` 检查，再准备隔离 Electron 依赖；不要原地重建共享或主仓库的 `node_modules`。
- 需要组合键（⌘R、⌘V）、调整窗口尺寸或重载页面时，不用 osascript 或 System Events，也不请维护者动手。做法是启动时加 `--remote-debugging-port=<端口>`，再用 Playwright `chromium.connectOverCDP` 连上：
  - 组合键：`Input.dispatchKeyEvent`，带 `modifiers: 4`（Meta）。粘贴另加 `commands:['paste']`，这样触发的是真实 paste 事件，主进程 `clipboard.readImage()` 那条路径也会走到。
  - 重载：合成的 ⌘R 通常触发不了菜单快捷键。先比较 `performance.timeOrigin` 判断是否真的重载了；没有，就改用 `Page.reload`，并在 `deviation` 里写明。
  - 窗口尺寸：`Browser.getWindowForTarget` 加 `Browser.setWindowBounds`。
  - 剪贴板：测试前用 `pbpaste` 备份，测完用 `pbcopy` 还原；还原不了的情况要写明。
- computer use 只能操作 test 实例的窗口。系统设置、钥匙串、系统弹窗一律不碰；只结束自己启动的进程，并按 PID 确认归属。曾有执行方 SIGKILL 了 SecurityAgent，属于越界。
- **无授权自动化验收**：不在测试 HOME 登录任何 Provider，不从真实 HOME 复制凭据。像 Claude 这种「确认没有接入」的负例，可以把 CLI 装进测试目录、不登录，记录子进程 argv、环境变量名和生成的配置，结论写明「只证明注入层」。
- **用户授权的真实 Provider 调试/验收**：才可用 `--provider real`。`--home real` 使用宿主登录态，外部 Provider 可能读取钥匙串或写入真实 HOME，不能称为全隔离。`--home staged` 只暂存受支持 Provider 的获准认证材料，不回写；不支持时报告并由用户决定，不自动切换到真实 HOME。两种方式都要保持 Scry `userData` 隔离，并说明凭据、原生记录和额度边界。
- 证据按 [W33-evidence.md](../plans/remote-runtime-v2/handoff/tasks/W33-evidence.md) 准备：截图、录屏、抽帧、`result.json`、日志摘录。
  - 仓库是公开的，证据只能放 GitHub 草稿 release `evidence-<任务>-<SHA8>`，不发布、不打 tag、不提交进仓库。
  - 核验方下载：`gh api -H 'Accept: application/octet-stream' repos/<owner>/<repo>/releases/assets/<id>`。

## 判定要诚实

- 判 pass 必须有证据证明那件事真的发生了，不能用「操作执行了」代替「效果发生了」。曾经有一次 R2 被判了 pass，实际重载并没有发生，因为 act_ui 的按键不带修饰键；后来按原始帧自查才撤回。
- 报告里的时间线要和录屏、日志对得上。kill 发生在第几行输出，以抽帧和日志时间戳为准。
- 「界面没出错」不等于符合预期。R1 第一次验收时，被杀的那一轮既没有中断提示，恢复后还整轮消失，这些都是缺陷。应该先写一条会失败的测试，再修，然后重跑。
- 判定「原来就有的问题」，要在基线提交和当前 main 上各复现一次并截图；做不到，就不能这样判。
- 代码在证据之后又改过，就要在最终 SHA 上重跑受影响的场景，旧证据放进 `attempt-N/`。
- 矩阵要求覆盖多个 Provider 的场景，不能只跑一个当代表；跑不到的标 unverified，并写明原因。
- 报告里的错误码要区分内部原因和对外暴露的码。例如 `session_message_not_granted` 对外映射成 `target_not_allowed`（`src/daemon/session-messaging.ts`）。

## 停报与性能

- 任务单写了停报线，就严格执行：触发就停下来报告，附原始样本，不越界改别人独占的文件。例如 W33-B 的 O1 测出 OpenCode 一会话一进程的开销后停报，正确。
- 性能对比要在同一台机器上交替跑（A/B/A/B），并记录负载。高负载下的数字不能当结论。长跑和全量测试前先拿 `MEASURING` 锁。
- CI 的 `Performance compare` 失败时，先看同源对照（candidate 和自己比）是否也失败。如果是，并且同一份代码在别的提交上通过，就判为噪声。
- `packaged-electron` 在 main 上本来就红：shard 1 是 Meta Prompts DOM 超时和 WebAssembly CSP，shard 2 是 `agentMenu()` listbox 聚焦超时，shard 3 是 `electron-security-smoke`（`assertPickerAnchored`）。PR 上要逐项和 main 的同一 shard 对比，不能笼统写「和 main 一样」。
- `host-process-orchestration-edge.test.ts` 的「defers >2,000」曾因 `legacy-import.ts` 切片过小（4 ms）在 4 核 CI 多次撞 5 秒超时；W33-E（#317）把 `maxSliceMs` 调到 16 ms 后已压到约 1 秒内（不改 5 秒超时和断言）。类似慢测应通过 profile 改快测试或导入切片，不放宽超时。
- 已证实的 Provider 性能/架构边界（避免重复排查）：
  - OpenCode（W33-C #318）：MCP 配置为进程/目录级、无按会话请求头；冷启 80 秒的根因是每进程在 `OPENCODE_CONFIG_DIR` 重装 `@opencode-ai/plugin` 与代理劫持回环 MCP；正确解是共享插件安装目录与模型缓存、隔离单轮 `OPENCODE_CONFIG`（含 bearer token），并限制池上限与空闲回收。
  - Qoder（W33-D #320）：带内置 MCP 工具清单后多出的约 3–4 秒几乎全在 Qoder CLI 启连与模型消化工具清单，Scry 侧合计 ≤45 ms，后续不在 Scry 侧做无根据优化。

## 核验方自查

- 核对时以代码、CI 和证据为准，不以执行方的口述为准。重点检查：每个修复是否先红后绿、是否从真实入口测试、负向对照是否齐全。
- 本地复跑：在仓库外 worktree 执行 `npm ci --ignore-scripts`，再 `npm rebuild better-sqlite3`，然后 `npx vitest run <文件> -t <名称> --reporter=json` 读出单例耗时；和 main 交替各跑三次再下结论。
- 写给执行方的回复、给维护者的总结，都要把「谁做、何时做、做完怎么判」写清楚。维护者要求「完全交给 agent」时，缺什么能力就让执行方补齐，不要把操作转给维护者。
- 给仓库写文档时，先核对代码里的实际接入点。曾经误把工具组注册写成了模块级的 `registerToolGroup`，实际上是在 `injection-service.ts` 自己创建的 registry 里注册。
