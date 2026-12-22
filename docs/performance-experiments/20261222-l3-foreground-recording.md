# 前台真实使用 L3 采样观察（2026-12-22）

## 范围与证据

- 安装版 `/Applications/Scry.app` 0.2.253（日志 build `5dd783c0...`，对应安装的 `16a291786` 开发打包构建）。
- 用户在正常桌面会话中开启 `SCRY_PERF_RECORD=1` 后使用；只读快照 `performance-0.jsonl` 中该 build 的会话 `8e38c6b4-9e1b-48bd-83ab-dc1ac5250475`，04:14:32–04:26:11 UTC，约 11 分 39 秒。
- 139 个 `resource` 样本（每 5 秒）、139 个 `renderer` 样本、365 个 `trace` 样本。只有 1 个会话，未达到 L3 的 ≥2 会话门槛；数据未上传。

## 结果

| 指标 | 全段 | 末尾 60 个稳态样本 |
|---|---|---|
| 进程工作集合计（Browser+GPU+Utility+Tab） | 均值 523.9 MB，p50 524.2，p95 593.6，max 706.2 | 均值 512.9，p50 528.7，p95 530.0 |
| 进程 CPU 合计（单核百分比） | 均值 21.87%，p50 22.55%，p95 25.73% | 均值 20.66%，p50 21.29%，p95 24.47% |
| 分进程 CPU 均值（全段） | Tab 17.66%、GPU 3.06%、Browser 1.13%、Utility 0.01% | — |
| 分进程工作集均值（全段） | Tab 283.5 MB、Browser 146.8 MB、GPU 62.2 MB、Utility 31.3 MB | — |
| Renderer 帧率 / 慢帧 / 长任务 | 均值 118.74 fps；每 5s 慢帧均值 0.29、长任务均值 0.5 | — |

- `counters`：`activeRuns` 全程为 0，trace 缓冲/丢弃/失败计数均为 0。
- 139 个样本中 `remote.client.request` 有 94 个（69 个 >1s）；其中大量约 20s 的请求是 `executionTargetWork` 的 long poll（`lane.targetWork`，`reused: 0`；因 `executionTargetWork` 不在 `measuredOperations` 白名单中，trace 标为 `op.other`）。这些不是慢响应故障，不能直接算作 CPU 热点。
- 该会话同时启用了 `installRendererPerformanceMonitor`；其连续 `requestAnimationFrame` 循环会迫使闲置页面持续产出 120fps 帧，渲染进程 CPU 不能直接当作正常（未开启记录）使用成本。此前同一安装版未开启记录的 `ps` 快照曾观察到空闲 CPU 约 0.1%、总工作集约 495 MB，但仅是一次快照，不能替代 L3 对照。

## 本轮测量代码调整

Renderer 诊断监控改为活动驱动：只在可见页面有 DOM 变更、指针/键盘/滚轮/滚动/动画事件或运行中的 CSS 动画时才启动 rAF 采样；无活动 400ms 后停止请求帧。长任务 `PerformanceObserver` 仍覆盖完整窗口。这样记录开启时不会把空闲页面强制推到 120fps，帧数与慢帧统计只来自真实活跃帧。`performance-monitor.test.ts` 新增行为测试（空闲停止 rAF、变更后恢复、窗口报告），相关 4 项与 `npm run typecheck` 通过；真实前台 App 的复测尚未进行。

## 局限

- 旧截图 3.4 GB / 169.3% CPU 与新会话工作负载不同，且新会话包含测量监控，不能据此宣称 100 倍。
- 仍需同一版本、关闭记录的完整 L3 日常样本与更多会话；`packaged-electron` 既有失败与 PR #420 合并仍待维护者处理。

## 修复后复测（2026-12-22，同一安装方式）

安装并在记录开启下重启 build `7d3ad4dd95d7`（提交 `9349c0eb3`，含活动驱动 renderer 监控与空主机停止轮询）后，前台会话 `6dcb5626-9e87-45c9-a757-021df0b525b0` 前 93 秒的 18 个 `resource` 样本：

- 进程工作集合计：均值 534.7 MB，p95 611.3 MB，最后 517.8 MB（含启动期回落）。
- 进程 CPU 合计：均值 4.25%（启动期波动），p95 8.62%，最后 1.47%；其中 Browser 0.89%、Tab 0.56%、GPU 0.01%、Utility 0.01%。
- Renderer：18 个样本中只有启动探针的 1 个样本有帧，最后 5 个样本均为 0 帧；空闲不再被监控强制产生 120fps。
- 同版本仍观察到 `ipc.desktopRemote:list` 32 次/93 秒（约 20 次/分钟）；因用户配置了远端主机，空列表停止轮询分支未触发，后续改用快照未变时不发布来减少 React 重绘。

该复测只有单个短会话，不能替代 ≥2 会话 L3；但它直接验证了 renderer 监控的观测者开销：记录开启时 CPU 从旧样本的约 20.7% 单核降到约 1.5% 末值，空闲帧为 0。

## 后续构建复测（2026-12-22）

- `7d3ad4dd95d7`（提交 `9349c0eb3`）前台会话 `6dcb5626...` 共 10 分钟、122 个 `resource` 样本：进程工作集均值 449.3 MB、p95 532.9 MB、末值 373.5 MB；CPU 合计均值 1.95%、p95 5.19%、末值 1.09%（末样本 Browser 1.09%、GPU 0%、Utility 0%、Tab 0%）。35 个 renderer 样本仅启动探针 1 个有帧，其余 0 帧；trace 前列为 `remote.client.request` 69、`ipc.desktopRemote:list` 59。
- `c4afdaff1` 安装后的构建 `a8fb28dedbac` 在窗口隐藏的 7 分钟内记录 87 个 `resource` 样本：工作集均值 483.1 MB、末值 423.6 MB；CPU 均值 1.22%、末值 1.20%；renderer 样本 0（隐藏窗口跳过），trace 只有 44 个 `remote.client.request`，没有保留可见窗口时的 `desktopRemote:list` 轮询。该构建已替换安装，并带 `SCRY_PERF_RECORD=1` 启动。

## 剩余边界与未完成项

- 旧截图 3.4 GB 的 1/100 是 34 MB；当前仅 Electron 的 Browser/GPU/Utility/Tab 进程工作集就约 424 MB，加上 daemon 约 60–100 MB，无法用 Electron 架构达到字面 100 倍内存；空载 CPU 已从记录开启时的约 20% 单核降到约 1%，但这不能替代同负载下的 100 倍证明。
- PR #420 的 `c4afdaff1`、`9349c0eb3`、`6433aa549` 均未出现 review-kit PR 审查评论（分别等待 15 分钟超时）；本地 `review-kit auto` quick 通过，不能当作 PR 自动审查通过。`packaged-electron` 仍是既有失败。
