# 远端会话与工作台

## Sub-features

- 打开远端：从「机器」页选目标机和项目进入远端工作区/会话，读取远程历史和运行状态。
- 远端发送与控制：发送、排队、steer、停止、fork、回执未知阻断；控制发送到执行端主机。
- 远端工作台：总览、文件、Diff、终端、Artifacts 等页签使用远端主机数据和路径，不落回本机。
- 远端会话与项目管理：归档、恢复、删除 Scry 副本、草稿跨重连保留、附件传输限制；侧栏远端项目行支持多端同步的置顶、重命名、移除（不展示 Finder 打开），托管 worktree 会话按 `projectCwd` 归入源项目。
- 版本差异：协议不匹配、旧主机不支持操作、输入回执未知时给出明确原因和阻塞。

## How to get to it (user POV)

打开「机器」，连接目标机，展开项目点会话（或「新建会话」）。在远端对话输入/排队/停止；右侧打开工作台页签；在侧栏或已存档里管理远端会话。

## 怎么验证

- 单测：`npx vitest run src/renderer/remote-controls.test.ts src/renderer/remote-prompt-queue.test.ts src/renderer/remote-run-controls.test.ts src/renderer/remote-workbench.test.ts src/renderer/remote-trace.projection.test.ts src/main/remote/desktop-client-session.test.ts src/main/remote/desktop-client-queue.test.ts src/main/remote/desktop-client-receipts.test.ts src/daemon/host-process-remote-session-actions.test.ts`
- 受控 UI：`npm run build && node scripts/desktop-remote-ui-smoke.mjs`，加 `--session-parity-only`、`--composer-history-only`、`--remote-settings-only`、`--session-lifecycle-only`、`--unknown-receipt-only`。
- 本机 host 链路：`npm run build && node scripts/desktop-remote-host-smoke.mjs --dev`；完整跨 SSH 需两台已授权机器，未跑就写未验证。
- 核对副作用：发送/排队/停止确实写入或执行在远端主机，重连、重启或重新打开后历史/队列/状态与主机一致。
- 运行 `node scripts/desktop-remote-ui-smoke.mjs --scenario=runtime`。断线重连后，窄侧栏能区分两个短名称的远端项目。首次悬停时若操作按钮挤窄名称，应可看到全名，主机标签、新建和更多操作仍可用。
- 回执未知时阻止新发送和自动出队，核对并解除只放弃未收到的提交，不重发已收到任务。
- 远端工作台的文件/终端/Diff 读取远端路径；附件超限/协议旧版本不静默降级。

## Gotchas

- UI smoke 使用受控远端场景覆盖渲染和路由，不等于真实 SSH 主机；host smoke 和真正跨机步骤要分开报告。
- 结果未知不是失败或成功；不要重发或自动出队来猜结果。
- 远端主机较旧时可能不支持项目管理、删除/归档或工作台；`···` 禁用并显示升级原因，不要把禁用态当回归。
- 测试实例通常 `SCRY_REMOTE_HOST=0`；验证远端会话要显式连受控 host，不能污染真实用户的远程连接。
- 远端缓存/准备历史不是当前运行状态；连接断开时不要拿本地缓存断言远程已送达或已完成。
