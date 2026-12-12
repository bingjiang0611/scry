---
name: modern-web-guidance
description: 在 Scry renderer 编写或改造 HTML、CSS、Web API 时查询现代 Web 指南和浏览器兼容性。产品样式与文案遵循 scry-design-system；不用于 Electron 主进程或原生界面。
---

从仓库根使用开发依赖（缺失时见[安装说明](../../../docs/agent/instruction-loading.md#web-tools)），不临时下载或全局安装。用简短英文查询单个问题，按结果 id 读取指南：

```sh
DISABLE_TELEMETRY=1 node_modules/.bin/modern-web-guidance search "modal dialog"
DISABLE_TELEMETRY=1 node_modules/.bin/modern-web-guidance retrieve dialog
```

按需查阅 [官方工作流](../../../node_modules/modern-web-guidance/skills/modern-web-guidance/SKILL.md)，命令入口以上述本地路径为准。根据项目实际 Electron/Chromium 版本判断支持范围；指南不能替代运行验证。
