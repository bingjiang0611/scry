# 2026-12-16 启动与半年历史滚动

## 假设

1. 首屏 hydration 不应被最近文件夹和 catalog health 拖住。
2. daemon 本地 socket 不应等待 provider CLI/模型环境探测。
3. 连续上翻的批次合并上限偏小，导致半年历史需要过多轮 IPC + React commit。
4. 旧历史 prepend 时每轮 `aria-label` 使用窗口相对编号，会让全部旧轮的 memo 失效。

## 改动

- `useWorkspaceState`: `listProjects` 成功后立即 `hydrated`，`recentFolders`/`readCatalogHealth` 独立落定。
- `host-process`: `refreshRemoteProviderSnapshot()` 不阻塞宿主装配。
- `history-older-batch`: 连续上翻预算提高到 12 页 / 1000 items / 1.2M chars / 120ms。
- `transcript` + `parsedSessionTurns`: 每轮携带稳定 `ordinal`，`aria-label` 使用稳定总轮数 ref。

## 验证

本机 macOS，12 核，L2 计时锁。修改前后分别构建，轮换 `out/` 交替测量；长历史脚本每次新建半年 fixture，0 failure。

### 启动（`b4s-startup-timing.mjs --samples 4`，daemon-cold）

| 轮次 | 基线 P50 | 基线 P95 | 改后 P50 | 改后 P95 |
|---|---:|---:|---:|---:|
| 1 | 847.0 ms | 893.1 ms | 787.4 ms | 791.1 ms |
| 2 | 773.6 ms | 779.9 ms | 767.5 ms | 771.4 ms |

daemon-running 两轮 P50 在 385–434 ms 之间波动，未稳定改善。目标 800/500 ms 尚未证明达到。

### 半年历史滚动（`session-switch-draft-bench.mjs --scenario longterm --days 180`）

| 轮次 | 基线总耗时 | 基线最差单页 | 基线批数 | 改后总耗时 | 改后最差单页 | 改后批数 |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 738 ms | 123 ms | 9 | 451 ms | 149 ms | 5 |
| 2 | 798 ms | 132 ms | 9 | 451 ms | 148 ms | 5 |

总耗时改善约 40%，但最差单页从 123–132 ms 增至 148–149 ms（约 +17 ms）。目标 ≤400 ms 尚未达到；最差单页回退需要继续处理。

## 单元与类型检查

- `history-older-batch.test.ts`、`useAgentSession.test.ts`、`useAgentSession-trace.test.ts`、`ChatTranscriptTurns.test.tsx`: 61 passed。
- `npm run typecheck`: node + web 通过。

## 停止后的对话重渲染（实验）

`transcript` 不再把全局 `liveRunId` / `completedLiveRunId` 传进每个旧轮次，改为为每轮传入布尔值 `liveArrivalEligible` / `footerArrivalEligible`，停止或结束时只有匹配的轮次重渲。`ConversationViewBody` 把 `pendingQuestions`、`stopStates`、fork/answer 回调稳定化，避免父级渲染时整段对话失效。

`performance-native.mjs markdown` 两轮交替测量（`stopToSettledVisibleMs` 最差样本）：

| 轮次 | 基线 immediate | 改后 immediate | 基线 visible | 改后 visible |
|---|---:|---:|---:|---:|
| 1 | 320.6 ms | 290.8 ms | 306.3 ms | 234.7 ms |
| 2 | 311.8 ms | 298.5 ms | 244.9 ms | 263.0 ms |

同期机器负载约 6.4–7.0 / 12 核，且同一构建早先低负载一次测量为 168 ms；A/B 有约 7–10% 的趋势但波动大，目标 150/80 ms 未证明达到。

### 半年历史：大页读取 + 锚点二分（2026-12-17）

假设：单页 40 轮导致每批需要 7–8 次串行 daemon 读取；同时 `firstVisibleTurn` 在每次滚动时线性扫描所有轮次并强制布局。改为单次 `loadSessionOlder` 请求 `limit: 140`，并用按纵向顺序的二分查找定位首个可见轮次。

两轮交替 A/B（`--scenario longterm --days 180`，同期 loadavg 约 6.5–7.5 / 12 核）：

| 轮次 | 基线总耗时 | 基线最差单页 | 基线批数 | 改后总耗时 | 改后最差单页 | 改后批数 |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 487 ms | 155 ms | 5 | 417 ms | 181 ms | 4 |
| 2 | 522 ms | 164 ms | 5 | 420 ms | 183 ms | 4 |

总耗时下降约 14–19%（4 批对 5 批），但最差单页从 155–164 ms 回退到 181–183 ms（约 +17–27 ms）。目标 ≤400 ms 仍未稳定达到，最差单页回退仍是未解决项。

未保留的实验：
- 窗口创建后预热 daemon：cold p50 797–802 ms，基线 782–784 ms，无收益且略慢，已撤回。
- 继续增大批次到 16 页 / 2600 items / 2.6M chars 或 limit 160/200：批数不降或最差单页升至 199–239 ms，已撤回。
- 连续上翻时并发预取两页：总耗时 432–464 ms，不如顺序 limit 140（417–420 ms），已撤回。

## 未验证

- 停止响应 150/80 ms、切换 40/25 ms、打开长对话 60/40 ms、输入 16/8 ms。
- 八小时连续运行与长时间 soak。

### 第 14 轮：流式输出期间的无关组件更新（2026-12-17）

`scripts/renderer-transcript-profile.mjs --app --controls`（生产 App + 离线 renderer bridge，200/1000 轮）显示，模型每输出一个 delta，`Sidebar` 也会提交一次。原因是 `app-shell.tsx` 给 `Sidebar` 的 `onRetryProjects` / `onChooseFolder` 每次渲染都传入新函数，绕过了 `Sidebar` 自身的 `memo`。改用 `useEventCallback` 稳定这两个回调。

| 指标（30 个流式 delta） | 基线 200 轮 | 改后 200 轮 | 基线 1000 轮 | 改后 1000 轮 |
|---|---:|---:|---:|---:|
| `Sidebar` 提交次数 | 31 | 1 | 31 | 1 |
| `App` / `ChatView` 提交次数 | 31 / 31 | 31 / 31 | 31 / 31 | 31 / 31 |
| `TranscriptTurn` / `AssistantTurn` 提交次数 | 30 / 30 | 30 / 30 | 30 / 30 | 30 / 30 |
| 输入 30 键的 `Sidebar` 提交次数 | 1 | 0 | 1 | 0 |
| 输入 30 键的 `ChatView` 提交次数 | 31 | 31 | 31 | 31 |

这是 L1 更新计数收益；fixture 只有 1 个会话，双帧往返毫秒没有可分辨变化（stream p50 66.1→66.5 ms、66.6→67.3 ms）。输入阶段 `Markdown` 与 transcript 提交为 0；输入双帧往返受 2 帧下限约束（p50 ~33.3 ms），不能当作 16/8 ms 的单帧输入延迟指标。

同轮未保留的实验：
- 把停止后的 usage / git diff / projects / workspace 面板刷新用 `requestAnimationFrame + setTimeout` 延后：两轮 markdown native A/B 最差 `stopToSettledVisibleMs` 196→201 ms、203→234 ms，最差样本没有稳定改善，已撤回。
- `scripts/renderer-transcript-profile.mjs` 的 `MarkdownImpl` 锚点更新为 `useSampledMarkdownSource(source, streaming)`，并把 full App 下持久 `MutationObserver` 上限调整为 `mounted + 4`（200/1000 轮均为 8 个，不随总轮数增长）。

### 第 15 轮：打包产物与短时 soak（2026-12-17）

由于本机 session 的 Apple Development 身份签名报 `errSecInternalComponent`，使用 `CSC_IDENTITY_AUTO_DISCOVERY=false npm run pack:artifact` 构建本地开发包；`check-packaged-app` 与全部 `smoke:electron` 通过（未做发布签名/公证验证）。

`scripts/performance-soak.mjs` 用该打包产物运行短时循环，覆盖发送、流式/完成、两会话切换、新建对话、右侧面板开关、会话删除/目录回收：

| 运行 | 循环/时长 | 堆增长 | 预算 | DOM/监听/活跃 run 增长 | 结果 |
|---|---:|---:|---:|---|---|
| `SCRY_SOAK_CYCLES=10` | 10 / 5.8 s | 0.86 MB | 20 MB | 0 / 0 / 0 | 通过；无慢帧/长任务；startToTerminal p50 179 ms、max 231 ms |
| `SCRY_SOAK_LEAK_FIXTURE=1 SCRY_SOAK_CYCLES=5` | 5 / 5 s | 1.00 MB | — | DOM +5，listener +3 | 敏感度控制通过，脚本能检出故意泄漏 |
| `SCRY_SOAK_DURATION_MS=60000 SCRY_SOAK_CYCLE_DELAY_MS=50` | 169 / 62.6 s | 6.73 MB（脚本口径）；首末 7.98→17.91 MB | 20 MB | 0 / 0 / 0 | 通过；3 slow frames/3569 frames、4 long tasks（最长 70 ms）；startToTerminal p50 192.7 ms、p95 291.9 ms、max 775.2 ms；loadavg 6.57–7.19 |

60 秒运行只是重复开关/发送的短时观测，不能替代两小时空闲或八小时连续运行；高负载下 startToTerminal 与 cycleMs 长尾明显。

限制：`pathGroups.notExercised` 仍包括 startup、providers、compose（原生文字输入/草稿/附件）、controls、evidence、analytics、workspace、source-control、terminal、remote；尚未执行 2 小时空闲、连续 8 小时、多模型并行、网络中断/恢复、系统休眠/唤醒。

### 第 12 轮补充：稳定 `onForkTurn` 回调，删除流式/翻页时的整段对话重渲染（2026-12-17）

真实 App 路径下，`createSessionActions` 每次渲染都会生成新的 `forkConversationTurn` 函数，经 `createAppChatProps` 传到 `ChatView`，使 `ChatTranscriptTurns` / 每个 `TranscriptTurn` 的 memo 在每次 App 壳层渲染（流式 delta、历史 prepend）时全部失效。用临时比较器在半年历史场景记录 prop 变化：`onForkTurn` 在 3 次 prepend 中变化 3181 次，其他 prop 最多 10/2/1 次。

在 `app-interaction.tsx` 用 `useEventCallback` 稳定传给聊天视图的回调。半年历史 1440 轮 fixture 的临时渲染计数：

| 批次 | 基线 `TranscriptTurn` 渲染次数 | 改后 | 基线 commit | 改后 commit |
|---|---:|---:|---:|---:|
| 第 1 批（140 轮） | 150 | 150 | — | 14.8 ms |
| 第 2 批（1120 轮） | 1270 | 1120 | ~100–116 ms | 81.8 ms |
| 第 3 批（170 轮） | 1440 | 173 | ~54 ms | 57.0 ms |

L2 A/B（`session-switch-draft-bench --scenario longterm`，负载 6.8–7.6）总耗时没有稳定收益：基线 389/446/388/389 ms，改后 413/395/407/384 ms；最差单页基线 177/206/165/177 ms，改后 182/166/186/163 ms。收益按 L1 更新计数记录，不宣称历史总毫秒提升。

停止链路 L2 A/B（`performance-native-run.mjs bench markdown`，负载 6.6–7.0，9 个停止样本，交替两轮）：

| 运行 | 基线最差 settled | 改后最差 settled | 基线最差 terminal | 改后最差 terminal | 基线 DOM mutations 总和 | 改后 DOM mutations 总和 |
|---|---:|---:|---:|---:|---:|---:|
| 第 1 轮 | 181 ms | 159 ms | 158 ms | 142 ms | 20,556 | 18,788 |
| 第 2 轮 | 192 ms | 170 ms | 129 ms | 145 ms | 20,511 | 19,556 |

最差样本下降 22/22 ms，但 159/170 ms 仍未达到 150 ms 目标；DOM mutations 下降约 6–9%。

### 第 12 轮补充 2：合并 catalog 双写的目录同步，减少停止前的同步落盘（2026-12-17）

在主进程终态管线打点（native `markdown` 场景，provider 终态到 `agent:turnDone` 前）发现：单次停止的终态提交约 36–44 ms，其中 `catalog_settled` 之前占 20–32 ms，主要来自 `writeJsonRecoverable` 对 backup 和 primary 各做一次完整 `writeAtomic`（两次文件 fsync + 两次目录 fsync）。

改为：primary 有效时用 `linkSync` 复用旧 primary 的 inode 作为 backup（不再重写同样字节并 fsync），只写新 primary 的文件并做一次目录 fsync；磁盘 primary 无效或硬链接失败时回退到原来的 write-backup + write-primary 路径。仍保证 backup 是上一个持久的 primary，且最终目录 fsync 覆盖两次 rename。

- 单元测试：`app-store.test.ts`、`app-store-performance.test.ts`、`app-store-cache.test.ts`、`app-store-cross-process.test.ts` 共 38 项通过。
- 同机 high-load 两轮交替（loadavg 7.5–8.3，9 个停止样本）：停止 settled 中位 196→155 ms、233→171 ms；最差 214→222 ms、255→235 ms（第一轮最差仍受负载噪声影响，未达到 150 ms 目标）。
- 终态打点中 catalog 阶段约 25→19–21 ms（约 -5–8 ms/次停止）。未宣称停止最差样本已达到目标。

### 第 12 轮补充 3：停止终态通知不再等待 catalog 同步落盘（2026-12-17）

终态打点显示 `appSessionStore().record` 在停止路径上同步阻塞约 20 ms。调整为：只有停止/中断轮次（`r.stopped || status === 'interrupted'`）把 catalog 终态写入放到 `agent:turnDone` 发送之后、`handleRunCompletion` 返回之前；正常完成仍保持原顺序。Provider 已真实停止，canonical 轮次的 archive 仍先于 `turnDone` 提交，非 canonical 轮次仍先写 terminal progress，之后才发送 `turnDone`；没有跳过任何持久化。目录写入同步落盘，若失败仍在同一 completion 内发送 catalog 错误。

- `run-completion.test.ts` 8 项通过；更新了 interrupted 的 checkpoint 顺序契约（`catalog_settled` 移到 `renderer_terminal` 后），completed 顺序不变。
- L2 停止 A/B（native `markdown`，loadavg 7.0–8.4，交替两轮，每轮 9 个停止样本）：

| 运行 | 基线 settled 中位/最差 | 改后 settled 中位/最差 | 基线 terminal 最差 | 改后 terminal 最差 | 基线 DOM mutations | 改后 DOM mutations |
|---|---:|---:|---:|---:|---:|---:|
| 第 1 轮 | 209 / 270 ms | 149 / 201 ms | 252 ms | 162 ms | 19,283 | 15,010 |
| 第 2 轮 | 230 / 278 ms | 115 / 157 ms | 250 ms | 118 ms | 20,275 | 14,166 |

- 同版复测（loadavg 9.19）：settled 中位 142 ms、最差 183 ms；terminal 最差 148 ms。高负载下 settled 最差仍未稳定 ≤150 ms，但停止反馈和界面稳定时间均明显下降。

### 第 14 轮补充：真实输入延迟探针（2026-12-17）

`scripts/renderer-transcript-profile.mjs --app --controls` 增加事件级输入延迟采集：在页面内记录 `input` 事件的 `event.timeStamp` 到下一次 `requestAnimationFrame` 的间隔（单帧可见延迟），并用 Chromium Event Timing 记录 `processingEnd - processingStart`（事件处理耗时）；流式阶段每输出一个 delta 后插入中文 `中`，同时测量流式输出期间的输入延迟。

本机执行（loadavg ~8.2，生产 App + 离线 renderer bridge）：

| 阶段 | 轮数 | 事件处理 p50 / max | input→下一帧 p50 / p95 / max | 备注 |
|---|---:|---:|---:|---|
| 普通输入（30 个 ASCII 字符） | 200 | 0.1 / 0.6 ms | 14.3 / 22.2 / 22.3 ms | ChatView 31 次、Sidebar 0、transcript 0 |
| 普通输入（30 个 ASCII 字符） | 1000 | 0.0 / 0.5 ms | 7.8 / 14.9 / 56.9 ms | ChatView 31 次、Sidebar 0、transcript 0 |
| 流式 delta 同时输入中文 | 200 | — | 13.5 / 23.1 / 27.8 ms | ChatView 61 次（输入+流式）、Sidebar 1、transcript 30 |
| 流式 delta 同时输入中文 | 1000 | — | 1.6 / 24.5 / 26.4 ms | ChatView 61 次、Sidebar 1、transcript 30 |

输入事件处理耗时稳定在 1 ms 内；中位 input→下一帧达到 8–14 ms，但高负载下存在 22–57 ms 的帧调度长尾，尚不能宣称最差样本达到 16 ms 或理想 8 ms。流式期间 `Sidebar` 只提交 1 次，输入不再触发 transcript/Markdown 重渲染。

### 第 15 轮补充：最新打包产物 60 秒 soak 与当前切换/历史复测（2026-12-17）

使用当前 HEAD `0b6c89b0a` 重新执行 `CSC_IDENTITY_AUTO_DISCOVERY=false npm run pack:artifact`，打包校验（`check-packaged-app` 与全部 `smoke:electron` 场景）通过；随后运行 `SCRY_SOAK_DURATION_MS=60000 SCRY_SOAK_CYCLE_DELAY_MS=50 node scripts/performance-soak.mjs`：

- 198 cycles / 62.4 s；JS heap 首末 7.70→18.97 MB，脚本口径 plateau 6.73 MB（预算 20 MB）；DOM / event listener / activeRuns 末值 362 / 203 / 0，无增长。
- 2 slow frames、4 long tasks（最长 51 ms）；startToTerminal p50 149.6 ms、p95 388.5 ms、最差 761.3 ms（同期高负载）。
- 仍未覆盖 2 小时空闲、8 小时连续、多模型并行、网络中断恢复、系统休眠唤醒；`notExercised` 仍包含 compose/terminal/remote 等路径（打包 smoke 已另行覆盖部分 terminal/remote 权限与 IPC）。

当前 HEAD 复测（loadavg 8.0–8.2）：`session-switch-draft-bench --scenario switch` p50 30.0 ms、p95 41.7 ms、max 50.6 ms（目标 40/25 的首阶段中位达标，最差未达标）；`longterm` 总耗时 423 ms、最差单页 180 ms（目标 ≤400 ms 未稳定达到）。

### 第 15 轮补充 2：低负载窗口复测（2026-12-17，loadavg 5.4–6.3）

`b4s-startup-timing.mjs --samples 4`（timing-run 高负载标记 `highLoad: false`，loadBefore 5.41 / loadAfter 5.73）：

| 指标 | daemon-cold P50 / P95 / max | daemon-running P50 / P95 / max |
|---|---:|---:|
| navigationStart | 255.9 / 273.0 / 273.0 ms | 245.0 / 247.3 / 247.3 ms |
| readyAfterNavigation | 527.7 / 532.0 / 532.0 ms | 133.3 / 138.3 / 138.3 ms |
| runSurfaceReady | 783.6 / 805.0 / 805.0 ms | 373.5 / 383.3 / 383.3 ms |

冷启动 P50 783.6 ms 已低于 800 ms 第一阶段目标；P95/max 805.0 ms 仍高约 5 ms；理想 500 ms 未达到。

同一窗口复测：
- `session-switch-draft-bench --scenario switch`：p50 26.7 ms、p95 35.5 ms、max 38.2 ms，30 次全部完成；第一阶段目标 ≤40 ms 达标，理想 25 ms 接近但未达到。
- `longterm`：scrolledBackMs 404 ms（4 批，最差单页 178 ms，0 failure）；距离 ≤400 ms 第一阶段目标仅差 4 ms，高负载下曾为 423 ms，尚未稳定达标。
- `performance-native.mjs markdown`：open `medianFirstContentMs` 57.5 ms、`medianNativeOpenMs` 68.0 ms（分别对应首内容可见与原生列表可交互口径；需按验收口径确认，长对话 60/40 ms 目标尚未完整证明）。
- 停止同轮复测（loadavg 6.28）：settled 中位 166 ms、最差 219 ms，机器波动使停止最差仍未达标。

### 第 13 轮补充：拆分未挂载 Turn 壳组件（未证明收益，已撤回）

尝试把未挂载的虚拟占位壳与已挂载的正文拆成两层组件，以减少 1120 轮 prepend 时占位组件的 hooks/effect 数量。`ChatTranscriptTurns.test.tsx` 8 项与 typecheck 通过；高负载下与基线产物交替 3 轮（loadavg 8.6–9.3）：

- 基线 scrolledBackMs / worstPageMs：376/160、399/170、439/202
- 拆分后：412/178、420/206、427/182

3 轮中基线 2 轮更好且最差样本更差，未证明收益，源码已恢复基线并重建。

### 第 12 轮补充：停止时提前发送 canonical 终态（未证明收益，已撤回）

尝试让停止/中断中的 canonical 轮次与其它 Provider 一样，在 `persistTerminalProgress` 后、diff/归档前发送 `agent:turnDone`，再继续完成 diff、capture、archive、database 投影与 catalog 写入（不跳过任何持久化）；`run-completion.test.ts` 8 项与 typecheck 通过。

高负载交替 2 轮（loadavg 9.1–9.6，`markdown` 9 个停止样本）：
- 基线：settled 中位/最差 119/146、118/158 ms；terminal 最差 99/128 ms
- 提前发送：settled 中位/最差 125/152、118/147 ms；terminal 最差 125/115 ms
- DOM mutations 反而由 12242/12608 增至 14002/14378；无稳定收益，源码与测试契约已恢复并重建。

### 第 15 轮补充 3：soak 空闲采样选项与短空闲验证（2026-12-17）

`scripts/performance-soak.mjs` 新增 `SCRY_SOAK_IDLE_MS` / `SCRY_SOAK_IDLE_SAMPLE_MS`：完成负载循环后继续空闲采样，只在报告里记录空闲阶段 TaskDuration、heap、DOM 节点与 listeners 差值；默认关闭，不改变原 soak 流程。

用当前打包产物运行 `SCRY_SOAK_CYCLES=1 SCRY_SOAK_IDLE_MS=10000 SCRY_SOAK_IDLE_SAMPLE_MS=2000` 通过：空闲阶段约 10 s，5 个空闲样本，空闲 TaskDuration 42.4 ms，heap +0.53 MB，DOM 节点与 listeners 差值均为 0，`mainActiveRuns=0`。这是 10 秒级探针验证，不能替代 2 小时空闲验收；2 小时/8 小时与多模型、网络恢复、休眠唤醒仍未执行。

### 第 15 轮：真实 2 小时空闲 soak 结果（2026-12-17）

使用当前 app 源码构建的打包产物运行 `SCRY_SOAK_CYCLES=1 SCRY_SOAK_IDLE_MS=7200000 SCRY_SOAK_IDLE_SAMPLE_MS=30000 node scripts/performance-soak.mjs`，真实等待 2 小时完成（exit 0，durationMs 7,202,880）：

- 空闲阶段 elapsed 7,202,343 ms，240 个采样。
- Renderer TaskDuration 增量 52,857.9 ms（约占 2 小时单核的 0.73%）；heap 增量 +1.45 MB；DOM 节点、documents、listeners、mainActiveRuns 差值均为 0；全程 heap plateau 检查（+1.52 MB vs 20 MB 预算）通过。
- 空闲期间 renderer 报告 299,999 frames、0 slow frames、0 long tasks，maxFrameGap 32.8 ms。
- 主进程/daemon 资源：最后 5 s 进程窗口 Browser 0.60%、GPU 0.42%、Tab 1.35% of one core；daemon RSS 167.1→45.8 MB，CPU 时间 360→2060 ms；main RSS 66.2 MB，event loop p95 22.1 ms。
- 仍观察到后台唤醒：2 小时共 761 次 `ipc.desktopRemote:list`、234 次 `remote.client.request`（p50/p95 ≈20 s 长等待）；这不是零后台活动，但内存/DOM/监听/活跃运行数无持续增长。2 小时空闲达标证据成立；8 小时连续仍未执行。

### 第 15 轮补充 4：低负载窗口复测与 fork 包装实验（2026-12-17）

2 小时空闲 soak 结束后 loadavg 降至 4.0–4.3，复测当前 HEAD（app 源码与打包产物一致）：

- 启动：daemon-cold runSurfaceReady p50 765.6 ms / p95 788.6 ms / max 788.6 ms，全部低于 800 ms 第一阶段目标（loadBefore 4.04，highLoad false）；ideal 500 ms 未达到。daemon-running p50 412.7 ms。
- 半年历史：scrolledBackMs 391 ms（4 批，最差单页 164 ms，0 failure）；首次在有效低负载下进入 ≤400 ms 第一阶段目标。
- 切换：p50 26.5 ms、p95 37.6 ms、max 46.5 ms（30 次全部成功）；中位达到 40 ms 第一阶段目标并接近 25 ms 理想，最差首轮 46.5 ms 仍略超 40 ms。
- 长对话 open：medianFirstContentMs 53.2 ms、medianNativeOpenMs 62.1 ms、medianOpenMs 96 ms；按首内容可见口径达标 60 ms，按 nativeOpen 口径差约 2 ms。
- 停止（loadavg 4.26）：settled 中位 116 ms、最差 178 ms（9 个可信停止样本，最差样本 DOM mutations 4666）；中位达标，但最差样本仍高于 150 ms 第一阶段目标。

另尝试把 `ConversationView` 内的 `fork` 包装成 `useEventCallback` 以稳定 `onForkTurn` 身份；typecheck 通过，但在 loadavg 5.5–6.0 的 A/B 中 stop 与 longterm 均无稳定收益（longterm base 415/185、374/158 vs stable 397/162、393/185），源码已恢复并重建。

### 第 15 轮：真实 8 小时连续 soak 与主进程堆泄漏修复（2026-12-17）

以 `SCRY_SOAK_DURATION_MS=28800000 SCRY_SOAK_CYCLE_DELAY_MS=1000 node scripts/performance-soak.mjs` 跑真实 8 小时（exit 0，durationMs 28,803,026）：

- 19,717 cycles / 19,717 samples。Renderer 侧 nodes 362、listeners 204→203、documents 1、heap 7.97→16.72 MB，全期 `heapDeltaBytes` −7,443,396（未增长），`mainActiveRuns` 全程 0；`performanceDroppedRecords=34517`、`performanceRecordingFailed=0`。
- `latencySummary`：`startToTerminalMs` p50 497.1 / p95 877.4 / max 1376 ms；`historyLoadMs` p50 4.7 / p95 133 / max 217.3 ms；`cycleMs` p50 669.4 / p95 1006.6 / max 1745.4 ms。Renderer 57 slow frames、61 long tasks（累计 4,257 ms，最长 179 ms，maxFrameGap 183.6 ms）。
- 但主进程出现单调增长：main `heapUsedBytes` 2h 87.7 MB → 4h 170.3 MB → 6h 240.5 MB → 结束 301.4 MB；main RSS 181.8 → 228.6 → 279.7 → 321.6 MB；最终 heapTotal 317.9 MB。daemon RSS 208.6 MB。
- 结论：8h 连续曲线未满足「无明显退化」。主进程增长不是 renderer 泄漏。

#### 根因与修复

主进程堆快照（`kill -USR1` 打开 inspector 后经 CDP `HeapProfiler.takeHeapSnapshot` 落盘）的强引用路径显示：已结束 run 的 trace 事件被 `DaemonRunRuntime.#runs` Map 持有，经 `cursor.latest.items` / `cursor.pushed` 保留整批事件对象；`#locks` 也只增不减。每次 start 产生一个游标，8 小时 19,717 次 run 全部留在内存。

修复（`a4be1a3e2`）：终端游标完成最终 trace 和 `agent:turnDone` 回调后裁剪，最多保留最近 8 个，供 `focusedRunSnapshot` 查询刚结束的 run；`#locks` 在当前 promise 仍是该 run 的表项时删除。新增回归测试覆盖 12 个已完成 run 只保留最近 8 个。

#### 修复前后真实 app 对照（120 秒高频 cycle，打包产物）

`SCRY_SOAK_DURATION_MS=120000 SCRY_SOAK_CYCLE_DELAY_MS=25`，分别在约 60 秒窗口取两份主进程堆快照：

| 指标 | 修复前（420 cycles） | 修复后（407 cycles） |
|---|---:|---:|
| 主进程堆节点数变化 | +36,312（226,838→263,150） | −17,076（224,806→207,730） |
| 堆节点 self bytes 变化 | +2,528,468 B | −155,052 B |
| 结束时 main heapUsed | 31,611,096 B | 20,296,716 B |
| 结束时 main RSS | 207,847,424 B | 170,868,736 B |
| performanceRecordingFailed | 0 | 0 |

本轮只证明该高频循环下的主进程堆不再随 run 数增长；完整 8 小时重新验证未执行，不能据此宣称 8h 已达标。其他第 15 轮场景（多模型并行、反复开关会话、网络中断恢复、休眠唤醒）仍未执行。

### 第 12 轮补充 4：稳定 workspace 文件链接上下文，消除停止/打开时的历史 Markdown 整棵树重建（2026-12-17，commit `49cf5651e`）

停止窗口的 `DOMMutations` 尾部长期在 4,000 左右（第 15 轮补充 4 的最差样本 4,666）。临时在基准脚本的 MutationObserver 中按目标节点归因后，突变集中在已挂载的历史轮次（如 `open-bench-b-turn-36..39`）：`UL/LI/P/H3/PRE` 被整批移除再添加，说明不是停止逻辑在更新，而是历史 Markdown 子节点被整体卸载重挂。

根因在 `WorkspaceFileLinkProvider` / `MarkdownImpl`：

- 上下文值原先随 `parent`、数组参数和回调身份变化而重建；即使 workspace 根列表与 filePaths 内容未变，也会产生新对象。所有挂载中的 `MarkdownImpl` 消费新上下文后重算 `components`，而 `components` 中的自定义元素函数身份变化会让 React 把整棵 Markdown DOM 当成新类型替换。
- 修复：`reuseWorkspaceFileLinkValue` 在工作区与 filePaths 内容一致时复用旧上下文值；`onOpen` 用 ref 保存最新回调并传给消费者稳定包装器。`MarkdownImpl` 的 `components` 身份只随 reveal 配置变化，链接解析从 ref 读取最新上下文；`MarkdownChunk` 仅在上下文对象变化时通过 `linkVersion` 重渲染，React 走正常 reconcile 而不是重建 DOM。
- 验证：`npm run typecheck:web` 通过；`MarkdownImpl.test.tsx`（25 项）和 `reveal.test.tsx`（9 项）通过。

#### 真实构建 App A/B（`out/` 轮换，`performance-native-run.mjs bench markdown`，交替两轮，loadavg 5.8–8.0）

| 运行 | 停止样本 DOM mutations 合计 / 最大 | 停止 settled 中位 / 最差 | 首内容中位 | nativeOpen 中位 | medianOpen |
|---|---:|---:|---:|---:|---:|
| 基线 A | 14,002 / 4,627 | 248.3 / 346.3 ms | 60.3 ms | 69.8 ms | 97.1 ms |
| 候选 A | 827 / 138 | 313.4 / 396.8 ms | 34.6 ms | 43.8 ms | 75.4 ms |
| 候选 B | 736 / 125 | 196.3 / 375.3 ms | 36.4 ms | 46.1 ms | 78.6 ms |
| 基线 B | 16,706 / 4,666 | 197.5 / 273.5 ms | 65.4 ms | 77.1 ms | 109.2 ms |

- 停止时 DOM mutations 下降约 94–96%，最差样本从 4,666 降到 138/125；停止毫秒数两轮没有稳定改善（本轮负载 5.8–8.0，最差样本仍超过 150 ms），因此只声明 L1 工作量和长对话打开收益，不宣称停止毫秒目标已达成。
- 长对话打开明显改善：`medianFirstContentMs` 60.3/65.4 → 34.6/36.4 ms，`medianNativeOpenMs` 69.8/77.1 → 43.8/46.1 ms；已低于首内容 60 ms 阶段目标并接近 40 ms 理想值（loadavg 5.8–8.0）。
- 半年历史 `--scenario longterm --days 180` A/B（loadavg 7.2–8.9）：基线 420/440 ms，候选 413/407 ms；两轮均挂载 1,440 轮且 0 failure，单页耗时仍约 170–190 ms，最差总耗时仍高于 400 ms 目标。
- 切换 `--scenario switch` A/B（loadavg 7.2–8.4）：基线 p50 27.4/30.7、max 38.1/49.9 ms；候选 p50 29.7/26.1、max 49.8/36.2 ms，没有稳定差异。
- 滚动位置稳定性另行跑 `node scripts/history-autoload-ui-smoke.mjs` 通过：200 轮 / 4 次加载，`anchorDriftPx: 0`、`liveAppendDriftPx: 0`、`failedPageAttempts: 1`；这是隔离 UI fixture 的补页锚点验证，不等同于 180 天真实历史的逐帧位置采样。

按用户要求，本轮不重跑 8 小时 soak。第 15 轮剩余场景（多模型并行、反复开关会话、网络中断恢复、休眠唤醒）仍未执行；停止毫秒尾部、输入帧调度长尾与半年历史最差总耗时仍是未达标项。
