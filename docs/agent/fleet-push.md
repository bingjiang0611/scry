# 手机推送（APNs）

Scry 的手机推送由 **Mac 上的 `scry-host` daemon** 直接通过 APNs HTTP/2 发送，不经过新的云端调度服务，也不依赖任务执行器。没有管理员配置时，推送是明确的 `disabled`（`not_configured`），不尝试发送，也不伪造成功。

## 组成

- `src/daemon/fleet-push.ts`：`createFleetPush(deps)` 工厂与 `FleetPushService`（`status` / `registrationStatus` / `register` / `revoke` / `revokePeer` / `notify`）。daemon 装配在 `src/daemon/host-process.ts`。
- `src/daemon/fleet-push-config.ts`：管理员配置校验与签名密钥读取（文件或 macOS Keychain 引用）。密钥只在真正发送时读取。
- `src/daemon/fleet-push-store.ts`：`<stateDirectory>/fleet-push-bindings.json`。按已认证设备的证书 SHA-256 保存 token / environment / bundleId，0600 原子替换；一个 token 只绑定一个设备。
- `src/daemon/fleet-push-apns.ts`：ES256 provider JWT 与标准 APNs HTTP/2 请求。只发送三种固定摘要（`attention` / `run_completed` / `run_failed`），不包含任务正文、prompt、路径、runId、设备 token 或任意调用方文本。APNs HTTP 200 只表示 APNs 已接受（`accepted`），不证明设备已收到；`410` / `BadDeviceToken` / `Unregistered` / `DeviceTokenNotForTopic` 会移除绑定。
- `src/daemon/fleet-push-remote.ts`：窄认证路由 `op: 'fleetPush'`，只接受 `status` / `register` / `revoke`。设备身份只来自已验证的 inner-mTLS 对端证书，请求体不能指定设备、token 以外的字段或任意通知内容。
- `experiments/remote-g0/swift/Sources/RemoteTransport/FleetPush.swift`：iOS 侧 wire 调用（`relayFleetPushStatus` / `relayFleetPushRegister` / `relayFleetPushRevoke`）。
- `apps/ios/ScryRemote/PushRegistration.swift`：iOS 注册/撤销控制器。`SettingsView` 等管理界面由对应页面接入 `model.push` / `@Environment(PushRegistrationController.self)`，这里不绑定具体 UI。

## 管理员配置

默认读取 `<userDataDir>/remote/fleet-push.json`（`FleetPushServiceDependencies.stateDirectory` 即 daemon 的 `remote/` 状态目录；Scry App 的默认 `userDataDir` 为 `~/Library/Application Support/Scry`，测试实例以实际启动参数为准）。文件必须属于当前用户、非符号链接且 GROUP/OTHER 无权限（`0600`）。

```json
{
  "version": 1,
  "bundleId": "com.scry.remote",
  "teamId": "ABCDE12345",
  "keyId": "FGHIJ67890",
  "environment": "sandbox",
  "identity": { "kind": "file", "path": "/Users/me/.config/scry/AuthKey_FGHIJ67890.p8" }
}
```

或使用 macOS Keychain 引用（不落盘密钥；其他平台没有注入 reader 时报 `keychain_unavailable`）：

```json
"identity": { "kind": "keychain", "service": "com.scry.remote.apns", "account": "AuthKey_FGHIJ67890" }
```

可采用系统 `security add-generic-password` 写入该条目；Scry 只调用 `security find-generic-password -s <service> -a <account> -w` 读取，不写回。`keyId`/`teamId` 为 Apple 的 10 位标识；`.p8` 必须是 PKCS#8 `-----BEGIN PRIVATE KEY-----`，文件模式也必须是 `0600`。

配置、密钥权限或格式无效时：`status()` 返回 `{ enabled: false, reason }`（`not_configured` / `invalid_config` / `identity_unavailable` / `keychain_unavailable`），注册路由返回 `fleet_push_disabled`，`notify` 返回 `status: 'disabled'` 且不发送。配置缺失、无效或密钥不可用均 fail closed；不会退化成半配置发送。`environment` 必须与 iOS 包的 APNs 环境一致，daemon 不会自动探测。

## 通知入口（调用点）

daemon 的 fleet 运行时（`fleet-host-adapter` → `FleetRuntime.deliverNotification`）已自动挂接：计划运行产生通知且 `channels` 包含 `iphone` 时，调用 `fleetPush.notify(kind)`；桌面通知中心/提示流由同一路径发布。`kind` 固定为 `'attention' | 'run_completed' | 'run_failed'`，不携带任务正文。

```ts
const result = await host.fleetPush.notify('attention') // 'attention' | 'run_completed' | 'run_failed'
```

`notify` 只在发送前和发送时重验：绑定设备的 grant 仍存在且仍有 `network` 访问权（`authorizesCertificate(fingerprint, 'network')`），否则跳过并清理该绑定；`environment` / `bundleId` 与当前配置一致的绑定才发送。返回 `{ status, accepted, failed, rejected, skipped, reason? }`，其中 `status` 为 `accepted`（全部 HTTP 200）/ `partial` / `failed` / `no_devices` / `disabled`；不包含 token 或密钥。设备 grant 被撤销时，`RemoteHostService.revokeDevice` 还会经 `onPeerRevoked` 钩子立即删除绑定。

## 现有 remote 路由如何注册

认证 remote 请求由 `dispatchRemoteRequest` 统一处理：先重验对端证书对应 grant，再按 `op` 找已注册路由。新增窄接口只需实现 `AuthenticatedRemoteRoute`：

```ts
import type { AuthenticatedRemoteRoute } from './authenticated-remote-route'

const route: AuthenticatedRemoteRoute = {
  op: 'fleetPush',
  handle(peerCertificateSHA256, request) {
    // peerCertificateSHA256 只来自已验证的 inner-mTLS 证书；不要信任 body 中的设备标识。
    return { ok: true } // 或 { error: 'bounded_code' }
  }
}
```

接线方式（`src/daemon/host-process.ts` 即此模式）：

- `createHostRuntime({ remoteRoutes: [route], onPeerRevoked: (peer) => ... })`
- 或直接 `RemoteHostService.create({ remoteRoutes: [route], onPeerRevoked: ... })`
- 当前 daemon 同时注册三个不同 op：`fleet`（iPhone 配对设备管理 fleet，走 `createFleetRemoteRoute`）、`fleetPush`（推送绑定查询/注册/撤销）和 `fleetPeer`（机间 daemon 转发，走 `FleetTransport.remoteRoute`）。
- `remoteRoutes` 经 `HostRuntimeInputs` → `RemoteHostServiceDependencies` → `InnerMtlsHostOptions` → `dispatchRemoteRequest(..., remoteRoutes)`。
- `handle` 抛错不会向外泄漏细节；路由应返回有界错误码（如 `invalid_request` / `device_not_authorized`）。未知 `op` 仍由既有逻辑拒绝。

`fleetPush` 路由的请求形状固定为 `{ op: 'fleetPush', method, token?, platform? }`；`token` 字段只作设备 token，路由本身不接收任意通知内容。

## iOS 端

- 默认工程没有 `aps-environment` entitlement，Debug/Personal Team 默认构建保持可编译；只有把 `apps/ios/ScryRemotePush.xcconfig.example` 复制为 `apps/ios/ScryRemotePush.xcconfig`（已被 gitignore）并填入具有 Push Notifications 能力的付费 Team / 描述文件后，才通过 `#include?` 启用 `ScryRemote/ScryRemotePush.entitlements`。`APS_ENVIRONMENT` 按构建配置填 `development` 或 `production`。
- `ScryRemoteApp` 安装 `PushAppDelegate` 并把 `model.push`（`PushRegistrationController`）放入环境。管理页面可调用 `await push.enable()` / `await push.disable()`，并读取 `push.state` / `push.hostState`。
- 启用时先请求系统通知权限，再向 APNs 注册；token 只在内存中等待已认证网关连接上传，不写入偏好设置或日志。未配对、权限被拒绝、主机未配置、缺少 entitlement、旧主机不支持该 `op` 都会显示为对应的显式状态，不报告为已注册。
- 令牌轮换在每次前台刷新时重新向 APNs 注册并上传（同一前台周期内相同 token 不重复发送）。解绑 / 撤销设备时先携带现有配对凭据尝试向主机撤销绑定（最多等 8 秒；网络不可达不阻塞本机解绑，但不能算作已撤销），再清除本地凭据与推送 opt-in。
- 通知内容只展示固定摘要；不包含任务正文，点击通知不执行任何操作。

## 已实现与未验证

已实现并可用单元测试验证：配置与禁用语义、token 校验与绑定隔离、单向绑定、固定载荷、JWT 签名、HTTP 200 记为 accepted、拒绝 token 清理、撤销重检、真实 inner-mTLS 路由注册/查询/撤销、iOS wire 编解码。

未在本仓库或本任务中验证：真实 Apple Developer 签名/provisioning、真实 APNs 网络投递与设备到达、真实 iPhone 上的权限弹窗和 Notification 展示、Keychain 条目在真实 macOS 上的 `security` CLI 读取、管理页面按钮接线（由页面实现方接入）。APNs 接受（HTTP 200）不等于真机送达。
