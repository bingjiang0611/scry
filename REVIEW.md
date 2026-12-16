# Scry PR 评审规则

只评审本次改动引入的可验证问题。构建、开发与交付流程由 `AGENTS.md` / `CLAUDE.md` 管理。
优先检查跨进程调用、权限变化、持久化结果及失败后的实际行为。

## Always check（Important / 必须改）

- 权限与信任独立。`full_access` 不得绕过仓库执行配置的信任检查。首次执行或指纹变化时重验 canonical cwd 与指纹，失败拒绝执行，自动授权不得显示为用户批准。
- Renderer 保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。仅通过有类型的 `window.scry` 调用经 main 校验的接口，不得开放任意命令、路径或 URL。
- 核对会话身份、运行控制与持久化的一致性。恢复、重试或中断必须作用于正确的运行实例，同一 Provider/profile 的认证与操作保持互斥。
- 保留证据来源、精度与可用性差异。不得把估算、推断、缺失或部分结果显示为精确结果，不得在公开日志和附件中泄露凭据、原始会话或私人路径。
- 保留 macOS 与 Linux 的 Chromium 沙箱、启动环境清洗、资源白名单和原生模块解包边界。不得用明文凭据后端规避平台问题，Recorder Core 保持独立。
- 若改动导致 `CLAUDE.md` / `AGENTS.md` 的明确合同或操作说明失效，指出具体冲突。权限、持久化、证据或发布策略变化须有维护者明确决定。

## Skip（CI 已查 / 低价值）

- 跳过 `tsc` 与 CI TypeScript 类型检查已覆盖的问题。
- 跳过 `npm test` 自动化单测、E2E 和 CI 自动化测试套件已报告的相同失败。
- 跳过锁文件 `package-lock.json` 的机械变动。
- 跳过 `fixtures/**`、`scripts/fixtures/**` 中的样例内容和 `reports/**` 中的生成报告。
- 跳过 `experiments/**` 中的实验与设计稿，包括 `experiments/ui-icon-redesign/**`。
- 跳过纯格式、个人风格偏好、无行为影响的重构建议及本次改动未引入的旧问题。

## 输出与证据要求

- 先列 Important，再列 Nit。最多报 3 条 Nit。
- 每条 Important 和 Nit 都必须附可核对的 `file:line` 源码证据及具体触发路径。
- 写清触发条件、调用或状态变化、实际后果与预期行为，必要时引用对应合同。
- 跨文件问题列出关键调用点与出错位置，同一根因只报一次。
- 不猜测，不把未核实的假设当作发现。证据不足时标明未验证范围，不作缺陷结论。
- 没有可验证的问题时，直接说明未发现需要报告的问题。
