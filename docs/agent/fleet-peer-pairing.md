# 机器间 Fleet 配对（scry-host CLI）

多台 Mac 的 daemon 可以互配为机器对等体，同步计划并跨机执行调度。配对复用现有 `scry1:` 邀请与 host 审批流程；没有配对的单机仍可独立运行定时计划。机间转发使用独立的 `fleetPeer` op，不经过 iPhone 的 `fleet` op 或 `fleetPush`。

## 前提

- daemon 已启用 remote host（`SCRY_REMOTE_HOST=1` 或默认打包运行）；关闭 remote 时不会主动建立出站连接，单机调度仍在本机运行。
- 在普通终端或 SSH 中操作，不能从 Scry 启动的 Agent/终端子进程里执行；需要交互 TTY。
- host 需开启命令行批准：`SCRY_EXPERIMENTAL_HOST_CLI=1`（或在桌面端「设置 → 后台服务」中启用「允许命令行批准」）。
- 命令入口为 daemon 同目录的 `scry-host`。两台机器各自使用自己的 fleet 设备身份，保存在 daemon 状态目录的 `fleet/`（0600），不复制私钥。

## 常用命令

```bash
# 查看本机身份（machineId、公钥指纹、hostId）
scry-host fleet-id --json

# 发起邀请：本机为 host，等待另一台机器加入
scry-host fleet-pair <peerMachineId> --label "Mac Mini" --wait
# 输出一行 scry1:... 邀请；把邀请交给对端，在 tunnel/本机端口可达的终端里执行：
scry-host fleet-join 'scry1:...' --label "Mac Studio" --wait

# 在 host 端批准待确认的机器配对
scry-host fleet-approve [<pairingId-or-prefix>]

# 查看绑定和出站状态；移除对端绑定
scry-host fleet-status --json
scry-host fleet-forget <hostMachineId> --yes
```

`--wait` 只等待配对进入已配对状态；`fleet-pair` 的输出含一次性 secret，不要写入日志或分享给无关设备。`fleet-join` 需要在 host 端完成批准（`fleet-approve` 或桌面确认）后才成功。邀请上的端口需可直连；跨 NAT 时先用 SSH 本地转发把 pair/run 端口映射到 `127.0.0.1`。

## 验证与未验证

已用单元/集成测试验证：CLI 参数与交互确认、实验开关与子进程拒绝、邀请编解码、host 审批后建立绑定、重启后本机与对端状态保留、撤销设备后 `fleetPeer` 调用被拒绝、`FleetTransport` 通过真实 inner-mTLS 路由转发 `fleetPeer`。

未验证：真实两台 Mac 跨机直连/SSH 隧道的端到端配对、真实公网/VPN 网络环境、打包 App 内 daemon 的长期重连与多对端压测。真机使用前请按上述命令手工验证，不要把单元测试通过当成跨机链路已验收。
