# 远程访问与配对

## Sub-features

- 本机入站：在「机器」页启用/关闭桌面访问，显示中继状态；桌面配对/运行链路走本机回环端口，LAN 直连监听可由 `SCRY_REMOTE_LAN=0` 关闭（host 启用时默认开启、绑定 `0.0.0.0:47820`，`SCRY_REMOTE_LAN_PORT` 改端口），连接仍需设备证书。
- 出站主机：添加/编辑 SSH 主机、连接/断开/取消重连、显示主机指纹、读取远端项目和新建会话。
- SSH 邀请：生成短时邀请、复制、旧未完成邀请失效；远端确认后完成配对。
- 手机配对：生成 2 分钟有效二维码/文本码，主机核对设备指纹并确认；显示等待确认、已配对、连接中。
- 已授权设备：列表、指纹/批准方式、吊销授权；移除本机主机连接不撤销远端授权。

## How to get to it (user POV)

点左侧「机器」：在「允许访问本机」区生成 SSH 邀请或配对手机；在「连接其他主机」区点「添加主机」填邀请或地址；展开主机看指纹、项目和连接控制；「已配对的设备」里确认/吊销。

## 怎么验证

- 单测：`npx vitest run src/renderer/remote-pairing.test.ts src/renderer/constants/remote-copy.test.ts src/main/remote/enrollment.test.ts src/main/remote/host-identity.test.ts src/main/remote/desktop-transport.test.ts src/main/remote/remote-lan-listener.test.ts src/main/remote/desktop-client-connection.test.ts src/daemon/host-process-pairing.test.ts`
- 真实本机链路：`npm run build && node scripts/desktop-remote-host-smoke.mjs --dev`；登录启动相关跑 `node scripts/login-start-smoke.mjs`。
- 核对副作用：按运行模式查监听地址——桌面配对/运行链路在本机 `127.0.0.1`，未关闭 LAN 时直连监听在 `0.0.0.0:47820`（`SCRY_REMOTE_LAN=0` 才关闭，测试实例默认关闭）；生成邀请写入临时状态且短时有效；新邀请让旧未完成邀请失效；添加主机持久保存 anchor 指纹。
- 配对手机必须在主机端确认指纹后才进入已授权；吊销后刷新设备列表消失、后续连接被拒绝。
- 主机指纹不符或地址错误时停止，不接受新指纹；离线/断开时连接状态和错误如实显示，不冒充已连接。

## Gotchas

- 测试实例默认关闭入站和 LAN（`SCRY_REMOTE_HOST=0`、`SCRY_REMOTE_LAN=0`）；别为测试去开真实公网监听或复制凭据。
- 二维码/邀请要短时有效且只给预期设备；不能用长期 token 或跳过主机确认换方便。
- 主机指纹变化必须停止流程；不要自动信任陌生指纹或放宽 `authorized_keys`。
- 主机状态未确认和已连接不同；远端已有缓存项目不代表当前能新建会话。
- 移除本机保存的主机不会撤销远端授权；已配对不等于当前已连接；真实两台机/iPhone 验证另算 L3。
- 添加主机后重读连接状态和 anchor 指纹；只看到列表行不算配对完成。
