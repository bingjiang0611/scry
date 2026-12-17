# Scry PR 评审规则

本文件定义 PR 中应报告和忽略的问题。
构建、开发与交付流程遵循 `AGENTS.md` 和适用的 `CLAUDE.md`。
只报告本次改动引入或直接扩大的可验证风险。

## Always check（Important / 必须改）

- **执行授权**：`full_access` 不免除仓库配置的独立信任校验。首次执行及指纹变化时必须重验 canonical cwd 和内容或可执行文件指纹，失败即拒绝，自动授权不得冒充用户批准。
- **进程隔离**：保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。Renderer 只能通过类型化 preload 调用经 main 校验的接口，不得获得任意命令、路径或 URL 执行能力。
- **状态与恢复**：检查并发启动、重试及恢复是否造成重复注册、会话错绑或持久化数据丢失。同一 Provider/profile 的认证与操作必须互斥，停止进程前须重验身份。
- **证据与隐私**：保留证据精度、可用性和 Provider 能力差异。不得将估算或缺失数据显示为精确结果，不得在公开日志或附件中泄露凭据、原始会话及私人路径。
- **平台与分发**：不得取消启动环境清洗、资源白名单、preload CJS 或原生模块解包边界。macOS 与 Linux 均须保留 Chromium sandbox，不得默认使用明文凭据后端。
- **规则同步**：改动使 `CLAUDE.md` / `AGENTS.md` 的现有说明失实时必须指出。权限、持久化、证据及发布策略变化须有维护者明确决定。

## Skip（CI 已查 / 低价值）

- 跳过 `tsc` 和 CI TypeScript 类型检查已经覆盖的问题。
- 跳过 `npm test` 自动化单测、E2E 与 CI 自动化测试套件已经报告的问题。
- 跳过锁文件 `package-lock.json` 的常规依赖差异。
- 跳过 `fixtures/**`、`scripts/fixtures/**` 的样例内容及 `reports/**` 的生成结果。
- 跳过 `experiments/**` 的实验与设计稿，包括 `experiments/ui-icon-redesign/**`。
- 跳过纯格式、个人命名偏好、无行为差异的重构建议及无关历史问题。

## 输出与证据要求

- 按实际影响排序，先列 Important，再列 Nit，最多报 3 条 Nit。
- 每条 Important 和 Nit 都必须提供可核对的 `file:line` 源码证据。
- 每条发现都要说明具体输入或前置状态、触发路径、实际后果及预期行为。
- 跨模块问题须核对调用方、被调用方及已有保护条件，指出最早出错的位置。
- 同一根因合并报告，给出最小修复方向和可验证的回归场景。
- 不猜测未核实的行为。证据不足时列为未验证项，不计入发现。
- 没有可证实的问题时直接说明未发现问题，不为凑数添加建议。
