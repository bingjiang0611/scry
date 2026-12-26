# 远端会话与工作台

## Sub-features

- 打开远端：从「机器」页选目标机和项目进入远端工作区/会话，读取远程历史和运行状态。
- 远端发送与控制：发送、排队、steer、停止、fork、回执未知阻断；控制发送到执行端主机。
- 远端工作台：总览、文件、Diff、终端、Artifacts 等页签使用远端主机数据和路径，不落回本机。
- 远端会话与项目管理：归档、恢复、删除 Scry 副本、草稿跨重连保留、附件传输限制；侧栏远端项目行支持多端同步的置顶、重命名、移除（不展示 Finder 打开），托管 worktree 会话按 `projectCwd` 归入源项目。
- 版本差异：协议不匹配、旧主机不支持操作、输入回执未知时给出明确原因和阻塞。
- iOS 待发送消息：侧栏、当前任务和历史会话可核实结果，沿用原请求重试，或在主机查无记录后明确选择放回草稿。

## How to get to it (user POV)

打开「机器」，连接目标机，展开项目点会话（或「新建会话」）。在远端对话输入/排队/停止；右侧打开工作台页签；在侧栏或已存档里管理远端会话。

## 怎么验证

- 单测：`npx vitest run src/renderer/remote-controls.test.ts src/renderer/remote-prompt-queue.test.ts src/renderer/remote-run-controls.test.ts src/renderer/remote-workbench.test.ts src/renderer/remote-trace.projection.test.ts src/main/remote/desktop-client-session.test.ts src/main/remote/desktop-client-queue.test.ts src/main/remote/desktop-client-receipts.test.ts src/daemon/host-process-remote-session-actions.test.ts`
- 受控 UI：`npm run build && node scripts/desktop-remote-ui-smoke.mjs`，加 `--session-parity-only`、`--composer-history-only`、`--remote-settings-only`、`--session-lifecycle-only`、`--unknown-receipt-only`。
- 本机 host 链路：`npm run build && node scripts/desktop-remote-host-smoke.mjs --dev`；完整跨 SSH 需两台已授权机器，未跑就写未验证。
- 核对副作用：发送/排队/停止确实写入或执行在远端主机，重连、重启或重新打开后历史/队列/状态与主机一致。
- 回执未知时阻止新发送和自动出队，核对并解除只放弃未收到的提交，不重发已收到任务。
- 远端工作台的文件/终端/Diff 读取远端路径；附件超限/协议旧版本不静默降级。 核对手机 MCP 风险项保留问题本身，不能带出宿主路径或凭据键名。
- 手机恢复：在 macOS 跑 `python3 apps/ios/Checks/catalog-refresh.py`。重启后明确拒绝的消息只可移除。未知消息核实后放回原主机、原会话，首条消息放回该主机的新任务。已有文字和附件应保留，合并超限或解码失败时检查草稿与磁盘待发送记录都未丢失。
- 在手机等待期间加附件、切换任务，从侧栏放回时如超限，点「整理等待时添加的附件」，只移除新添的附件后再放回。核对迟到的照片按恢复后的剩余额度加入。切回旧历史页发送时，查主机收到的会话 ID、正文和另一页草稿。恢复后手动改选项目或 Provider，刷新后仍应保留选择。
- 从首页切换项目或 Agent Profile 后返回当前任务。控件不符时，手机应阻止发送、保留草稿并提供「恢复会话设置」。原地重试被拒、收到回执但还没有新会话事件、发件箱写入失败时，检查原会话标识和附件仍在。新选的 Profile 可以独立发消息，不能排到原任务后面。
- 同一个 Profile 从项目 A 切到 B，分别在 B 读取完成前后返回 A。项目列表命中缓存时也应只看到 A 的斜杠命令，核实放回后可以向 A 续发。
- 手机读取 Provider 列表超时后点刷新，确认主机收到新请求，旧请求的迟到结果不改变新列表。用只读目录检查缓存写入失败提示，权限错误不能证明设备已锁屏。
- 从主机 A 切到 B 的筛选再打开工具面板，数据与来源都应来自 B。选择全部主机后，工具面板显示实际读取的单台主机。网关仍持有未决回执时保留手机的原请求 ID。下游查无记录不能单独证明可放弃。

## Gotchas

- UI smoke 使用受控远端场景覆盖渲染和路由，不等于真实 SSH 主机；host smoke 和真正跨机步骤要分开报告。
- 结果未知不是失败或成功；不要重发或自动出队来猜结果。
- 手机查无记录仍可能已经执行。放回草稿后再发送会创建新请求。原生离线检查覆盖临时文件和草稿绑定，不能证明 iPhone 联机操作或主机已执行。
- 远端主机较旧时可能不支持项目管理、删除/归档或工作台；`···` 禁用并显示升级原因，不要把禁用态当回归。
- 测试实例通常 `SCRY_REMOTE_HOST=0`；验证远端会话要显式连受控 host，不能污染真实用户的远程连接。
- 远端缓存/准备历史不是当前运行状态；连接断开时不要拿本地缓存断言远程已送达或已完成。
