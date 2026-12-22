# 2026-12-22：按需性能采集与 trace 图片复用

## 观察到的开销

- 0.2.253 真实日志中，2 小时窗口记录 159,779 次 `remote.client.request`；旧本地 daemon trace 读取在每次流式 hint 上回读完整 trace 和图片，日志里同一时段出现 2,904 次 bulk 与 5,807 次 control 请求。
- App 默认启动就启用本地性能日志：每 5 秒采样进程资源、每 5 秒刷新渲染器帧循环，并把全部 IPC/远程请求写入 JSONL；这是长期自身开销。
- 隔离 App 的 80 块流与单附件端到端只有 37 次 `remote.client.request`（修复后记录），说明 delta 路径不再每次 hint 重读整份 trace。

## 改动

- 默认关闭磁盘性能采集。普通启动不创建 journal、不安装渲染器监控、不启动全进程采样；`SCRY_PERF_RECORD=1` 显式开启，`SCRY_PERF_LOG=1` 保持 stdout 诊断并在未显式关闭时同时开启 journal，`SCRY_PERF_RECORD=0` 强制关闭 journal。
- trace reset/snapshot 时若 host 报告的图片数量与已加载附件数量相同，直接复用已加载附件，不重复请求每张图片；数量变为 0 时显式清空附件，避免残留旧图。
- 相关提交：`265b1cae1`（delta 后同步权威 run view）、`4c00d2e87`（图片数量未变时跳过重读）。

## 验证

- 受影响单测：`performance-recording.test.ts`、`performance-timing.test.ts`、`performance-journal.test.ts` 与 `daemon-run-*.test.ts` 全部通过。
- `npm run typecheck` 通过；review-kit quick 通过（0 important）。
- 隔离实例 `app start --provider smoke --home empty` 可运行并生成正确记录；真实安装版 L3 与替换安装需要单独执行。

## 局限

- 本轮没有跑满 30 个日常样本或 2 个真实会话，L2/L3 不宣称改善；默认关闭后日常性能日志只有用户显式开启才有。
- 侧栏扫光动画保持原视觉；GPU 合成成本仍在，不把隐藏窗口测量当作前台 App 结论。
