# 2026-12-22：按需性能采集与 trace 图片复用

## 观察到的开销

- 0.2.253 真实日志中，2 小时窗口记录 159,779 次 `remote.client.request`；旧本地 daemon trace 读取在每次流式 hint 上回读完整 trace 和图片，日志里同一时段出现 2,904 次 bulk 与 5,807 次 control 请求。
- App 默认启动就启用本地性能日志：每 5 秒采样进程资源、每 5 秒刷新渲染器帧循环，并把全部 IPC/远程请求写入 JSONL；这是长期自身开销。
- 隔离 App 的 80 块流与单附件端到端只有 37 次 `remote.client.request`（修复后记录），说明 delta 路径不再每次 hint 重读整份 trace。

## 改动

- 默认关闭磁盘性能采集。普通启动不创建 journal、不安装渲染器监控、不启动全进程采样；`SCRY_PERF_RECORD=1` 显式开启，`SCRY_PERF_LOG=1` 保持 stdout 诊断并在未显式关闭时同时开启 journal，`SCRY_PERF_RECORD=0` 强制关闭 journal。
- trace reset/snapshot 时若 host 报告的图片数量与已加载附件数量相同，直接复用已加载附件，不重复请求每张图片；数量变为 0 时显式清空附件，避免残留旧图。
- 相关提交：`35ace27d0`（delta 读取与合并）、`265b1cae1`（delta 后同步权威 run view）、`4c00d2e87`（图片数量未变时跳过重读）、`0f0309970`（默认按需采集）、`c8310f632`（resync 不污染最新视图）。

## 验证

- 受影响单测：`performance-recording.test.ts`、`performance-timing.test.ts`、`performance-journal.test.ts` 与 `daemon-run-*.test.ts` 全部通过。
- `npm run typecheck` 通过；review-kit quick 通过（0 important）。
- 隔离实例 `app start --provider smoke --home empty` 可运行并生成正确记录。
- 开发打包构建为 0.2.253，构建指纹前缀 `99996d30bd51`，已备份并替换 `/Applications/Scry.app`（`CSC_IDENTITY_AUTO_DISCOVERY=false`，未做发布签名/公证；`check:packaged-app` 通过）。`smoke:electron` 在重启后的终端录制历史断言 `found:false` 失败，未定位到与本改动有关的证据。
- 安装后以 `SCRY_PERF_RECORD=1` 启动前台 App，首 60 秒 13 个资源样本：Tab 工作集中位 251 MB，Browser 167 MB，GPU 66 MB；Browser/GPU/Tab 平均单核 CPU 1.3% / 1.0% / 7.3%（Tab 峰值 20.9%），60 秒内 12 次 `remote.client.request`。截图旧版本为 3.4 GB 内存与 169% 总 CPU；不是同负载日常样本，不能直接计算倍数。
- 随后停止旧主进程与旧 daemon，普通 `open -a /Applications/Scry.app` 重新启动；新建 daemon supervisor/daemon 为 17795/17797，未设置记录环境变量时性能日志未追加新记录，确认默认按需采集生效。
- 安装版打包 soak（隐藏 App、临时 userData、2 轮）：4.42 秒完成，JS heap delta 230 KB（预算 20 MB），DOM 节点/监听无增长，537 帧、0 慢帧、0 long task，最大帧间隔 44.8 ms；2 轮共 132 次 `remote.client.request`，p50 1.4 ms、p95 186.2 ms。
- review 发现 H1F1 已修复并用回归断言覆盖：需要 resync 的 delta 不再覆盖 `cursor.latest`，完整 snapshot 会重新同步权威视图。

## 局限

- 前台 App 样本只有 13 个且是空闲/启动阶段，未达到日常 L3 的 30 样本、2 会话门槛；重启后的新 daemon 尚未在同负载下单独做完整 L3 采样。
- 侧栏扫光动画保持原视觉；GPU 合成成本仍在，不把隐藏窗口测量当作前台 App 结论。
