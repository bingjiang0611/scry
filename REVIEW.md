# Scry PR 评审规则

`.agents/AGENTS.md`（根 `AGENTS.md` 符号链接）定义开发与验证流程，`REVIEW.md` 定义评审范围和报告标准。
只报告本次改动引入或扩大的问题，优先追踪跨层调用、并发时序和失败分支。

## Always check（Important / 必须改）

- **执行信任**：`full_access` 和自动授权均不得绕过 trust gate。首次执行或指纹变化时重验 canonical cwd 与内容或可执行文件指纹，失败必须拒绝，自动放行不得标为用户批准。
- **Renderer 隔离**：保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。仅允许经 typed `window.scry` 调用校验过的 main handler，禁止任意命令、路径或 URL IPC，不得放宽 CSP。
- **授权与持久化**：浏览目录不授予权限。宿主须在明确选择后校验并持久化授权，发送时重验。检查并发、迁移和恢复是否导致丢失记录、重复建档或串用身份。
- **证据与隐私**：保留证据精度、可用性和 Provider 能力差异。禁止将推断标为精确值、将入队标为上传成功，或在日志和附件中泄露凭据、原始会话及私人路径。
- **运行与分发**：同一 Provider/profile 的认证与操作必须互斥，停止进程前须重验登记身份。macOS 与 Linux 均须保留 Chromium sandbox、启动环境清洗、资源白名单及原生模块解包边界。
- **规则同步**：若改动使 `.agents/AGENTS.md` 或 `docs/agent/` 的现有指令过时，指出具体冲突和受影响的行为。权限策略变更须有维护者明确同意。

## Skip（CI 已查 / 低价值）

- 跳过 `tsc` 和 CI TypeScript 类型检查已覆盖的诊断。
- 跳过 `npm test` 自动化单测、E2E 和 CI 自动化测试套件已报告的问题。
- 跳过锁文件 `package-lock.json` 和生成报告 `reports/**`。
- 跳过测试夹具 `fixtures/**`、`scripts/fixtures/**`。
- 跳过实验与设计目录 `experiments/**`，包括 `experiments/ui-icon-redesign/**`。
- 跳过纯排版偏好、无行为影响的重写建议和本次未扩大的历史问题。

## 输出与证据要求

- 每条 Important 和 Nit 都必须提供 `file:line` 源码证据、具体触发路径和可观察后果。
- 写明触发输入或前置状态、经过的调用方、错误分支及实际影响，跨层问题附关联代码位置。
- Important 仅报告违反合同或导致实际行为错误的问题，Nit 仅报告有明确收益的小问题。
- 最多报 3 条 Nit。同一根因合并报告，按影响排序。
- 不猜测，不引用未经核实的假设。缺少源码证据或无法确认触发路径时不列为发现。
