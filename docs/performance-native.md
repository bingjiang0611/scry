# 固定基准、主分支对照和 PR 反馈

Node 正式比较使用 ABAB，不再把两次独立 `performance:bench` 的非交替结果送入正式比较器。`performance:bench` 仍用于单侧诊断和 counter 采集；不能伪造 `interleaved` 标记使它通过正式门禁。

在候选根目录执行。两个 worktree 应分别安装对应 lockfile 的依赖；**baseline 必须是可覆盖的一次性 worktree**，冻结会覆盖其中的 harness/config，但不复制产品实现。

```bash
candidate="$PWD"
baseline=/absolute/path/to/disposable-baseline
node scripts/performance-abab-harness.mjs "$candidate" "$baseline"
node .agents/skills/scry-performance-climb/scripts/timing-run.mjs formal-node-abab -- node scripts/performance-abab.mjs --candidate "$candidate" --baseline "$baseline" --output /tmp/scry-node-abab --batches 20
node scripts/performance-abab-report.mjs /tmp/scry-node-abab
```

冻结命令与正式 CI 共用同一实现；文件读取或复制失败直接失败。报告同时核验完整样本及阶段证据，不仅比较两份 JSON 的数值。

```bash
# macOS：真实隐藏 Electron + 离线 Provider 夹具；不使用付费 Provider/手机
npm run build
node scripts/performance-native-run.mjs bench /tmp/scry-native-candidate.json
node scripts/performance-native-run.mjs compare /tmp/scry-native-baseline.json /tmp/scry-native-candidate.json /tmp/scry-native-report.md
```

Native 命令必须调用 `performance-native-run.mjs`。`performance-native.mjs` 是函数库，直接传入 `compare` 只会导入模块，不会执行预算比较；不能把其退出码 0 当作通过。

`performance-baseline.test.ts` 直接调用生产实现，固定场景与路径组一一对应：

| 路径组 | 场景 | 实际测量 |
|---|---|---|
| startup | `startup.recovery` | 临时 userData 恢复清理与 usage 读取 |
| providers | `providers.catalog` | 真实 skills/MCP 配置扫描 |
| navigation | `navigation.catalog` | 500 条临时 app session catalog 读回 |
| history | `history.page` | 4,000 轮中读取 40 轮 |
| compose | `compose.drafts` | draft 校验、更新、序列化和恢复 |
| send | `send.codex-fixture` | 受控本机 Codex app-server 的 thread/turn 请求与完整输出 |
| stream | `trace.delivery`、`renderer.batch` | 1,000 个 trace delta 的原始交付与 renderer 批投影 |
| controls | `controls.stop-lifecycle` | 受控本机 turn 上真实 interrupt/settle 生命周期 |
| persistence | `persistence.archive` | 临时 archive 的真实写入与 40 轮分页读取 |
| evidence | `evidence.projection` | 工具文件足迹与受限 evidence preview |
| analytics | `analytics.stats` | 240 条结果的 30/90 日 analytics 聚合 |
| workspace | `workspace.files` | 真实临时目录列表、文件读取、分页和写回 |
| source-control | `source-control.diff` | 真实临时 Git worktree diff |
| terminal | `terminal.delivery` | 1,000 块 Unicode 输出经过 TerminalOutputBridge |
| remote | `remote.loopback` | 真实 loopback relay auth、64 KiB leg payload 与会话交付 |
| resources-shell | `resources-shell.process` | 受控本机子进程 stdout、退出码和 resourceUsage 就绪 |

这是本地计算、文件和本机进程基准，不是 HTTP/WebSocket 压缩后字节、真实 Provider、浏览器 paint 或真机结果。测试只创建临时文件/Git/archive，不写用户会话或用户 DB，不运行真实 Provider Agent。生产路径正确性断言必须先通过，删除内容带来的变快不能通过。

每个场景有显式 `lane`、`workload`、warmup、sample 和迭代数。原有 `trace.delivery`、`renderer.batch`、`history.page`、`terminal.delivery` 保留 3 批预热和每批 20 次迭代，采样从 15 批统一为 20 批；其余场景从 7 批统一为 20 批，保留各自原 workload、warmup 和迭代数，不缩小大型 I/O。计时含固定正确性检查。这是批均值的 p95，不是单次用户请求 p95。门禁同时检查：

- 两侧 fixture/config 指纹与运行环境一致，全部场景/指标存在且有效；缺指标失败，不能补 0。
- 绝对预算防止逐次累积退化；相对基线序列化 bytes 最多 +5%，消息数不能增长；事件、turn、输出正文大小等工作量计数必须相等，减少内容也失败。
- Relay 响应读取到 EOF，并用 `Buffer.equals` 校验完整字节与长度。避免把通用断言框架遍历 64 KiB Buffer 的 CPU 开销算作传输耗时；重复响应的负向实验必须失败，不能只校验预期前缀。
- 原有四项批均值 p95 的绝对 20 ms 预算不变。新增磁盘/进程场景使用 `performance-budgets.json` 中显式上限。所有场景仍受 `min(该场景绝对预算, baselineP95 + max(10 ms, baselineP95*50%))` 的门禁约束；`source-control.diff` 的绝对预算仍是 1000 ms，不承诺拦住亚毫秒抖动。
- 回退退出码为 1，写 Markdown/JSON 报告。真实重复发布和截断 renderer 输出有负对照测试。

`.github/workflows/performance.yml` 的 Node job 对 base SHA 与候选 merge checkout 分别安装对应 lockfile 的依赖，将**同一份候选 harness、bench runner 和 Vitest 配置**放入两侧，串行测量，保留原始样本/清单/预算/报告 30 天。独立的 macOS native job 同样冻结夹具、构建 base/candidate，并在同一 runner 上**按场景交替**运行四种固定历史负载：`markdown`、`short`、`short-heavy`、`paged` 每个场景先 base 后 candidate 背靠背各测一次，再用 `combine` 合并成两侧完整报告。阈值、指标、样本数、每次工作量、warmup 与 App 启动次数均未改变，只改变测量顺序，避免某个持续数十秒的机器状态窗口整体落在单侧并伪装成代码回归。合并校验收到的分片必须同 revision、同 harness、同环境，缺场景、重复场景或任一分片含失败 lane 均直接失败，且失败时不留下半成品报告。比较 12 个原生点击到两帧就绪样本、单次启动/原生输入观测，以及每负载三次完成、三次中断的真实 main/preload/archive 生命周期。发送回执、首输出接收、终态通知、停止回执、停止终态及可读归档分别计时，并在 App 退出后独立读取 canonical turn 文件核对输出；这些 IPC 阶段继续独立列出，不冒充按钮时间。启动含驱动等待开销，不是 OS 冷启动。

`measurementVersion: 5` 另增每负载三组、每组四次真实按钮验收：Provider 已进入夹具但尚无 native turn ID 时停止、正常完成、正文可见后停止、再次在 native turn ID 前停止。使用 Chromium 原生输入和可信 Send/Stop 点击；不调用 `window.scry.start/stop` 替代按钮。停止夹具等待实际 interrupt，不靠延时自然结束。早停先等待夹具的 pending 通知，避免把 Provider 启动前的前门取消混作 Provider 中断。

- 正文必须属于当前 run，DOM 包含完整预期文本，且其文本矩形在视口中可命中、CSS 可见，并跨两帧保持可见。分别报告按钮到 Provider 输出接收、首次可见和两帧就绪；这不是物理显示器扫描输出时间。
- 停止必须得到正确 run 的终态、退出 activeRuns，且停止按钮消失、输入框恢复可编辑并跨两帧。终态回执与界面恢复分别计时。
- 十二次按钮与六次 IPC run 均在退出后独立核对归档；原生 turn ID 阶段及完整正文不能丢失。SQLite 必须 ready 且有十八条 result。旧四负载、12 次历史点击和六次 IPC 样本不变。
- 两侧按 `nativeHarnessFiles` 冻结同一脚本、隐藏窗口防护和 offline smoke Provider，再各自构建；不是对真实 Provider 性能的比较。禁止显示/聚焦窗口的防护在生产 main 创建窗口前安装。
- 按钮每场景固定三或六次观测，保留全部样本，不宣称日常 p95，不按失败重试或丢弃首轮。相对回归判定比较中位数（`*RunMedian`），每次观测的最大值（`*RunMax`）只受绝对上限 1000 ms 约束（见下文 2026-12 的门禁变更）；它是初始验收护栏，不是用户 SLO。原有预算不变。
- 停止场景的 Send→终态总耗时含驱动发起 Stop 的间隔，另记录 `driverStopDispatchMs`，不称作纯 App 阶段。原生观察器完成两帧后直接唤醒驱动，不再叠加历史加载 helper 的额外两帧等待。

首版按钮比较（version 4）正确性全部通过，但单次总耗时有两项超限；这不能被称为性能通过。version 5 固定增加采样并去掉重复驱动等待，不调整预算、不删除旧历史/IPC 样本。旧结果保留供复盘，只有新版本双侧实测能证明新门禁状态。version 5 首次 Actions（38772624533）仍有 1/132 项失败：paged 正常完成的 Send→空闲界面最大值为 181.2 ms，上限 181.0 ms；其他两次候选值为 81.3/83.2 ms。该次失败不能被后续绿灯抹去，耗时波动的来源尚未确定，也不以四舍五入或提高上限放行。

version 6 修正历史首屏断言：归档加载的现有权威合同是 `bootstrap/history-archive.ts` 的 10 轮默认首屏，而非更早页的 40 轮。旧 version 5 在 Actions 40995379812 的 baseline/candidate 四个负载均因此失败；保留该失败证据。固定数据集仍为 40×32、20×1、20×32、120×2，完整更早历史恢复、正文、输入、发送/停止与归档验收不变；不修改预算或指标。新旧 harness 不可混合比较，比较必须使用相同版本的双侧测量。

version 7 修正计数器校准边界：Actions 41013450982 的 candidate/short 在两次独立 CDP 窗口中比较空操作与一次 DOM 操作，启动期间的无关更新可使前者计数更高。现保留这两组原始计数，但用同一 renderer task 内的计数器读数证明空操作为 0、插入和移除为 2；仍通过真实 MutationObserver 计数，不填入预期值。丢失任一受控 mutation、校准缺失或旧版本证据均拒绝。四种负载、测量样本、预算及实际工作计数不变；这不是性能改善。

负向验证：阻断 Send 的 click 传播会缺少 pending 通知；阻断 Stop 会缺少终态/界面恢复；将正文设为不可见，即使终态已到也不能通过可见帧检查。三种破坏均须失败，恢复后再运行正常验收。

Native 测量前先用 `electron-builder install-app-deps` 准备 Electron ABI 的原生依赖，并解析 Electron 可执行文件，避免首次下载混入 JSON 输出。失败日志保留启动部分，不能只保留尾部而丢掉原生模块加载错误。

Native 比较器同时检查身份、环境、工作量、完整样本、真实输入和终态/归档证据，缺失 lane 或任一失败不能通过。初始绝对上限为历史两帧 500 ms、handler 延迟 100 ms、脚本 300 ms、输入两帧 250 ms、驱动启动 10 s、SQLite 统计查询 500 ms、各生命周期阶段 2 s，并保留相对上限；这是保守回退护栏，不是体验承诺。历史/输入底噪 50 ms，启动 500 ms，生命周期 100 ms。单次观测、多次观测的中位数和最大值都明确标注，不伪装成日常 p95。原始 JSON、失败日志、构建日志和双侧比较分别归档，不混入 Node 微基准。候选 fixture 或预算变更必须人工审查；不能靠缩小 workload 或提高预算消除失败。一次失败不能用无解释重跑抹掉。

依赖安装沿用各自 lockfile 的版本和 integrity。lockfile 的 `resolved` 指向 npm 官方 registry，因此外部 runner 不依赖任何内网镜像，也不需要额外的 host 替换配置；不会升级版本或跳过完整性校验。固定 baseline checkout 同样复制这份配置。安装输出和失败时的 npm 调试日志也归档，不能因为测量尚未启动就丢掉失败证据。

macOS native job 在 PR 上只在改动冻结 harness（`nativeHarnessFiles`）或其工作流时运行；普通 App PR 合入 main 后以父提交为基线测量，每个 push 独立 run，也可对分支手动 dispatch 立即测量。PR 评论把未测量写成“合入后在 main 测量”，不计为通过。同仓 PR 的独立 job 更新评论；写 token 的 job 不检出或执行 PR 代码。fork PR 只提供只读 Actions summary/artifact。评论同时汇总 Node/native 两个 job 的实际状态及报告；测量失败或缺失时明确没有有效比较。让它成为必需合并检查还需要仓库 branch protection 配置；提交本地文件不会自动改变远端设置。

本地比较也必须隔离两个源码目录、使用同一 harness/config/Node 和各自 lockfile；不能拿历史文档中的其他硬件或不同 fixture 数字当 baseline。可以用临时 detached worktree，但不要在同机并发跑耗时基准。

### 失败归因证据

Native 输出保留 `artifactFiles` 的逐文件 SHA-256；`lifecycleTraces` 保留现有 stdout 中的启动、start/stop IPC 和 Agent trace。`localRecording.diagnostics` 另保留隔离 App journal 中已有的启动、start IPC、主进程/renderer 资源和 health 丢失记录。两路 trace 可能重复，不能相加；journal 的队列可能丢记录，必须结合 health 判断，不能假称完整。

上述记录只在测量完成并退出 App 后导出；不改变日常采集内容、频率、格式、保留策略或预算。空记录或关闭记录表示该证据不可用，不表示耗时或资源占用为零。

CI 的 baseline/candidate 均经同一冻结版本的 `timing-run.mjs` 及其 `timing-observation.mjs` 依赖串行加锁，分别保存负载记录；`highLoad: true` 时不能宣称可信的延迟结论。仅当两次完整测量均成功、原始比较失败时，额外执行一次 candidate 同产物诊断。诊断必须通过 revision、环境、harness、各 lane 产物及 driver 指纹一致性校验，再用原比较器双向比较，保留 `control-forward.md` / `control-reverse.md`。双向检查避免只看到“第二次更快”，遗漏反方向超过既有预算的波动。

这不是把失败样本换掉的重试：原始 `report.md`、全部样本和失败状态保持不变；对照即使通过也不能放行合并。对照失败可证明同产物观测不稳定，但不能单独证明争用、GC 或排除分支回归。fixture 不完整或身份不一致时不产生有效 A/A 结论。

计时父进程另以 250ms 间隔记录 OS 暴露的 CPU tick 忙碌比例、20ms 分辨率的事件循环延迟直方图和 UTC 时间；最多保留 4096 个窗口（约 17 分钟），超出后标 `samplesTruncated`，仍保留全程观测到的最大延迟。没有 CPU tick 增量或直方图样本时记 `null`，不记 0。`observerCpuMs` 是采样父进程自身的 CPU 开销，不含子进程。它不直接测宿主调度、VM steal、Git 子进程 CPU 或 App 阻塞；必须结合 App trace/资源记录与 Node batch/GC 记录判断，也不能用“未观测到停顿”证明没有停顿。所有诊断仅增加证据，不扣除原始耗时、不改变退出码、高负载判断、预算或必需检查。

2026-11-06 三次 native 失败的方向互相翻转（同一产物在相邻两次测量中几乎对调），而阈值与工作量未变；这作为测量偏置的证据，不是通过结论。改成场景级交替测量后，单侧仍可能整段处于差窗口，但不再独占整个测量周期。交替测量不是重跑求绿：原始失败报告继续保留，任何一次运行的比较结果仍按原门限判定。

同一产物对照在同一天仍分别失败 3 项和 8 项（均为按钮/生命周期 `*RunMax`），主对照从 5–8 项降到 1 项（448.8ms，上限 417.9ms）。这说明 `*RunMax` 单行取六次或三次的最大值，在共享 runner 上一次 100–300ms 的调度停顿就会让该行报错。经维护者批准，这两类 `*RunMax` 行的固定噪声余量由 100ms 提到 250ms（其余不变：指标集合、样本数、工作量、绝对上限、1.5 倍相对阈值与计数器门禁）。这是经审批的放宽，不是无记录的门禁修改；要继续放宽或改为不阻塞都需要新的批准和同产物证据。当前 250ms 的边界由单元测试固定：基线 50ms 时上限 300ms，301ms 就失败。

2026-12 W26 的同产物诊断再次失败：同一份构建（`382c7754`）自己比自己，`*RunMax` 相差 260–311ms，超过 250ms 余量；12 次测量的 `loadBefore` 全程 10.6–16.1（3 核），`cpuBusyPercent` 中位数 80–100%，原始序列里最大值由随机位置的单次停顿决定（例如同一构建 `short-heavy` 的 `sendToTerminalMs` 为 `[462, 782, 548, 262, 370, 400]`）。三次或六次取最大值，离散度不会随测量变好而收敛。经维护者批准，按钮与生命周期行的**比较统计量由最大值改为中位数**，其余不变：250ms 固定余量、1.5 倍相对阈值、绝对上限（按钮 1000ms、生命周期 2000ms）、样本数、工作量、启动/输入/SQLite 单次行、fixture p95 行和全部计数器门禁。现在每个这样的指标有两行：`*RunMedian` 用中位数和基线比较（基线中位数 + max(250ms, 0.5 × 基线)，再受绝对上限约束）；`*RunMax` 只把每次观测的最大值和同一绝对上限比较，任何一次卡死仍会失败。中位数忽略三次里的一次、六次里的两次停顿，每次都变慢的回归照样会移动它；只在少数观测里出现的间歇性变慢不再由相对判定捕获，只受绝对上限约束，这是本次变更接受的取舍。单元测试固定：三次里两次超过 280ms（基线 30ms）即失败，六次里三次停顿会把中位数拉过上限，单次 2001ms 撞上生命周期绝对上限即失败。改回最大值、提高余量或改为不阻塞都需要新的批准和同产物证据。

同一次复核发现历史打开的 `nativeOpenMs` / `handlerDelayMs` / `scriptMs` 的 `fixtureP95` 也是最大值：十二个样本的 p95 取的是排序后的第十二个。#277 合并后的 main 推送就红在其中一行（`short.nativeOpenMs.fixtureP95` 75.7→145.0ms）。经维护者另行批准，这三项同样改为两行：`*.fixtureMedian` 用十二个样本的中位数与基线比较，沿用原来的 50ms 固定余量和 1.5 倍相对阈值；`*.fixtureMax` 只把最大值与原绝对上限（500 / 100 / 300ms）比较。`domNodes.fixtureP95` 是计数而不是计时，不变。单元测试固定：十二个里五个卡到 480ms 仍通过，任一个超过 500ms 由 `fixtureMax` 失败，全部 91ms（基线 40ms，上限 90ms）由 `fixtureMedian` 失败。

按钮 probe 的 `visibleReadyAt` 超时（W27：`native composer complete 9` 在共享 runner 上约 10% 出现，本机复现不了）现在随超时错误带出诊断：run 完成那一帧和界面稳定后 200 / 500 / 1000 / 3000ms 的转录区快照（目标 turn 是否存在、子节点数、回复文本是否在 DOM 与视口内、命中元素、滚动位置、历史窗口横幅）。只在回复尚未可见时采集，不写进样本、不改变任何比较行；失败的分片会把 stderr 最后 8000 字符带进合并错误，所以 job 日志里能直接看到快照。

Node 侧的同日证据相同：`startup.recovery` 七批中六批为 1.2–1.35ms、一批 5.4ms，工作量计数始终是 4 个文件；同产物重测没有这一尖峰。原先固定余量只有 2ms，单次调度或缺页尖峰就会让 p95 判错。经同一维护者批准，固定余量提高为 10ms（仍受每场景绝对上限约束，且只在基线低于 10ms 时起作用）；11.4ms 上限与 12ms 失败由单元测试固定。计数器仍是主门禁。

2026-10-30 的 [CI 41045559281](https://github.com/bingjiang0611/scry/actions/runs/41045559281) 有 29 个相关计时行超出比较门槛；其中 paged 首次 complete 的 start receipt 为 428ms、terminal 为 688ms。与上一轮相比，同一 baseline 产物的 short-heavy startup 也从约 1064ms 变为 3843ms。这证明存在明显波动，但没有证明宿主争用、GC 或排除 App 瓶颈；不能把下一次绿灯当作本次问题已修复。新增的是归因证据，不是性能修复，门禁算法与固定负载不变。

### 托管 runner 上的 native 结果改为参考（2026-12）

托管的 3 核 macOS runner 在整个测量期间负载持续 12–21（每个分片都标 `highLoad: true`）。#278 那次 CI 只改了测量脚本，候选与基线是同一份 App 代码，仍有 3 行超限：两行 `fixtureMax` 单次卡顿撞上绝对上限（525.6 > 500、359.9 > 300），一行六次中位数翻倍（248.4 → 502.1，上限 498.4）。换统计量能减少误报，但不能让这台机器给出可信的结论。

经维护者决定：`Performance Check` 仍要求 `native` 跑完，并把成功或失败如实报告到 PR 评论和产物；但 `native` 的失败不再阻塞合并。被取消、被跳过或没跑都不算通过，这样“没测”不会被当成“通过”。门限、统计量、样本数、工作量和绝对上限一律不变。

native 验收改在专用 Mac（mac2）上手动执行，比较器、阈值与托管 job 完全相同：

```bash
scripts/performance-native-local.sh <baseline-ref> [candidate-ref] [output-dir]
```

脚本建立两个临时 worktree，把候选的冻结 harness 复制进 baseline，按场景交替测量，再 combine 和 compare。报告写到 `output-dir/report.md`，退出码与比较结果一致。测量前保持机器空闲；`revisions.txt` 和每个分片的 `*-timing.log` 记录了版本与机器负载，随验收结论一起保留。改动 native harness、App 启动、历史打开或发送/停止路径的 PR，合并前附上这份本地报告。托管 job 的结果只作参考，不能替代本地报告。
