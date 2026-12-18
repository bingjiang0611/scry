# 机器页

## Sub-features

- 本机卡片：CPU、内存、磁盘、Scry 占用表、后台服务状态、Scry 启动的 Provider 进程数；可展开明细。
- 执行目标：已连接远端主机的资源/在线状态；离线、版本不支持、读取失败分别显示。
- 已配对设备：入站已授权设备状态和连接情况。
- 刷新与采样：显示采样时间/年龄；刷新更新本机和已连接目标的样本。
- 新建远程会话入口：从执行目标的目录进入远端会话。

## How to get to it (user POV)

点左侧栏「机器」进入页面。看「本机」卡片，点「展开明细」看资源和服务；看「执行目标」「已配对的设备」；点「刷新」更新，点远端项目目录新建会话。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/MachinesView.test.tsx src/renderer/machines-view-model.test.ts src/renderer/hooks/useMachines.test.ts src/main/remote/host-metrics-op.test.ts src/main/remote/desktop-client-host-metrics.test.ts`
- 真实 App：test 实例打开页面，刷新后用系统进程/磁盘数据对照本机样本和更新时间；重开页面仍能读取新样本。
- 目标机断开时显示离线并说明连接后才能读资源，不能画 0%；版本不支持显示升级提示；读取失败保留上次成功数据并标失败。
- 核对 Provider 进程数只统计 Scry 后台服务启动的进程，不读命令行；点击远端项目真的进入该主机会话，不落回本机。
- 已配对设备状态与授权列表一致，吊销后刷新消失。

## Gotchas

- 资源读不到时不能显示 0%；「离线」「不支持」「读取失败保留旧样本」是三种状态。
- 采样有年龄，旧样本要标旧；刷新按钮点了不等于新样本已到。
- 隐藏 fixture 的进程/资源是合成的，不能证明真实主机采集；要对照系统进程或真实 host-metrics 测试。
- 远端读取失败不能悄悄换成本机数据；主机身份/指纹要先核对。
- Provider 进程表只含 Scry 启动的进程，用户手工启动的 Agent 不在表内是预期。
- 刷新后核对 sampledAt 真的更新；旧时间戳配新数据是假刷新。
