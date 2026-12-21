# Artifacts 预览与快照

## Sub-features

- 预览：在右侧「Artifacts」查看工作区中的 HTML、Markdown、图片和设计稿快照。
- 交互预览：HTML 按桌面 1440×900 或手机 390×844 视口运行并缩放适配侧栏，可切换尺寸。
- 添加项目文件：在「文件」面板选「添加到 Artifacts」，或从 Artifacts 点「添加项目文件」。
- 快照版本：同一标题和类型再次发布新增版本；版本是本机快照，不跟随源文件自动更新。
- 反馈：在作品上标注反馈位置和尺寸，反馈不会自动发送给 Agent。
- 级联：删除会话同时删除会话内作品快照，保留工作区原文件。

## How to get to it (user POV)

在本机托管会话右侧点 `＋` →「Artifacts」。点「添加项目文件」选择工作区 HTML/Markdown/图片；打开作品可切版本、写反馈；在文件面板也可把文件加入 Artifacts。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/ArtifactsSurface.test.tsx src/main/artifact-store.test.ts src/daemon/host-process-artifacts.test.ts`
- 真实 App：`npm run build && npm run test:artifacts:prebuilt`，或 `npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only --artifacts`。
- 核对副作用：快照写入隔离 `userData` 的 artifact 存储；关闭重开仍能按版本读回；同标题再次发布后版本数增加且旧版本保留。
- 修改工作区源文件不会自动改旧快照；重新发布才生成新版本，工作区原件保持不变。
- 删除会话后核对快照和索引都清理，工作区源文件仍存在；不会调用 Provider 或发消息。

## Gotchas

- 预览截图看起来对不算通过；要读回持久化快照文件、版本列表和重启后的内容。
- 快照和实时文件是两回事；只改源文件不重新发布会显示旧快照，这是预期。
- 以前容易把「未打开/类型不支持」显示成空白成功；不可用状态要保留说明。
- 删除会话应删快照但不删工作区原件，别把原件保留当失败。
- 隐藏 fixture 不覆盖真实存储和删除级联；必须用 App/IPC 路径核对。
- 同一标题和类型才新增版本，换类型或改标题是新条目，别用标题当唯一键。
