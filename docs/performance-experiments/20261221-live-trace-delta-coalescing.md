# 2026-12-21 · 本地实时 trace 改为 delta 并合并读取

## 现场与根因

真实安装版 0.2.253（build `6eac5e6dc0...`）在 15 分钟运行态日志里有 2,904 次 `remote.client.request` bulk 与 5,807 次 control 请求，循环约 75 ms 一次：每次 1 次 subscribe 事件、1 次 trace 读和 2 次 control desktop 查询；其间 Browser CPU 可到 36%，Tab 为 0。这组日志来自远程主机客户端路径，2 次 control 查询的具体 kind 尚未确认，作为后续线索保留。

本地 daemon 路径另有确定的重复工作：`readDaemonTrace` 从未发送 `delta`，host 每次返回完整 trace 快照和 `imageCount`，每次重新下载全部图片分块；`DaemonRunRuntime` 用单一 promise 链串行化 trace 读取，输出 hint 快于读取时每个 hint 都排队成独立读取，延迟逐次累积。

## 修改

- `src/main/daemon-run-trace-read.ts`：无 archive 的 trace 读取从第一次就发送 `delta: {}`；快照若带 `revision` 就返回 `{revision, count}` 游标，后续读取携带 `after` 由 host 返回 `trace_delta`。delta 回复只应用变更项，不重读图片。
- `src/main/daemon-run-runtime.ts`：trace 读取按 run 合并为 `TraceReadQueue`；读取进行中到达的 hint 合并为一次尾随读取，terminal 读取排在最后一次尾随读取之后。队列空闲即删除。
- 测试补充 delta 首读、delta 续读、仅变更条目时不重读图片，以及 hint 快于读取时的合并行为。

## 验证

- 受影响单测：`daemon-run-{trace-read,transport,stream,runtime,runtime-terminal,subscribe-terminal}.test.ts` 共 6 文件 60 项通过。
- `npm run typecheck` 通过（node + web）。
- L1 计数：`npm run performance:measure -- --scenario trace.delivery --repeats 1` 得 2 条 IPC、165,996 bytes，ratchet passed；`--scenario terminal.delivery --repeats 1` 得 2 条 IPC、30,109 bytes，ratchet passed。
- 全量 `test:unit` 在本机高负载（load 39）下尝试，10 分 51 秒时中止；失败项集中在 Pi RPC/启动探针（Electron-as-node 下子进程找不到 `node`，108 项）以及 30 秒超时的环境/实例测试，未见与本次改动相关的失败。
- 隔离 App（smoke Provider，`performance long stream` 80 块 + 1 张附件）产生 37 次 `remote.client.request`，其中 24 次 `lane.bulk`、2 次 `op.desktop`，流在 20 秒内结束；没有逐块重复图片请求。该实例负载高，只作为端到端连通性证据，不当作 L2 延迟数字。
- 真实安装版尚未替换，L3 未验证；`performanceDroppedRecords` 与主进程 CPU 的发布后收益需要安装新构建后复测。

## 范围与限制

- 真实日常 0.2.253 的计数来自 `~/Library/Application Support/scry/performance/` 快照；机器负载高，未将毫秒数用于结论。
- 本次未改变 trace 证据语义、保留上限或采集格式。
