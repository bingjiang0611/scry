---
name: chrome-devtools-cli
description: 在 Scry 开发中用 Chrome DevTools CLI 检查隔离测试页面的控制台、网络、可访问性、性能或内存泄漏。仅在允许使用该 CLI 时使用；不用于操作日常浏览器或生产实例。
---

从仓库根调用开发依赖（缺失时见[安装说明](../../../docs/agent/instruction-loading.md#web-tools)）。每个 shell 都使用以下设置，不全局安装，不要求 MCP 服务配置：

```sh
export CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1 CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1
node_modules/.bin/chrome-devtools status
```

查阅 [官方 CLI 工作流](../../../node_modules/chrome-devtools-mcp/skills/chrome-devtools-cli/SKILL.md) 和同目录 references，示例中的 `chrome-devtools` 一律用 `node_modules/.bin/chrome-devtools`。需要专题时按需读同包 skills 下的 memory-leak-debugging、a11y-debugging 等指南，使用 CLI 帮助核对相应命令，不假设 MCP 已接入。

遵守宿主浏览器工具限制。实际调试前确认隔离测试实例与目标；不要连接用户的运行中实例或放宽安全配置。普通 Chrome 结果不能证明 Electron 实测通过。
