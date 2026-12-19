# Scry PR 评审规则

`AGENTS.md` / `CLAUDE.md` 负责开发与验证流程，`REVIEW.md` 负责界定评审发现。
只报告本次变更引入或扩大的具体问题，优先检查跨层调用和失败分支。

## Always check（Important / 必须改）

- **权限与信任**：即使启用 `full_access` 或自动授权，首次执行和指纹变化时仍须重验 canonical cwd 与内容或可执行文件指纹。执行校验失败必须拒绝，自动授权不得标为用户批准。
- **Renderer 隔离**：保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。只允许经 typed `window.scry` 调用已校验的 main handler，禁止任意命令、路径或 URL IPC。
- **授权与持久化**：浏览目录不得授予项目权限。明确选择后由宿主校验并持久化，发送时重新验证。检查迁移、恢复和并发操作是否丢失记录、重复建档或串用身份。
- **证据与隐私**：保留精度、可用性和 Provider 能力差异。禁止把推断显示为精确值、把入队显示为上传成功，或在日志和评审附件中泄露凭据、原始会话及私人路径。
- **运行与分发**：同一 Provider/profile 的认证与操作必须互斥，停止进程前须重验登记身份。macOS 与 Linux 均须保留 Chromium sandbox、启动环境清洗、资源白名单和原生模块解包边界。
- **规则同步**：若变更使 `CLAUDE.md` / `AGENTS.md` 的现有指令失效，指出具体冲突。权限、证据、持久化或发布策略的有意变更须有维护者明确决定。

## Skip（CI 已查 / 低价值）

- 跳过 `tsc` 和 CI TypeScript 类型检查已覆盖的诊断。
- 跳过 `npm test` 自动化单测、E2E 和 CI 自动化测试套件已报告的问题。
- 跳过锁文件 `package-lock.json`。
- 跳过夹具 `fixtures/**`、`scripts/fixtures/**`，以及实验与设计目录 `experiments/**`。
- 跳过生成报告 `reports/**`、纯排版偏好和无行为影响的改写建议。

## 输出与证据要求

- 每条 Important 和 Nit 都必须提供 `file:line` 源码证据、具体触发路径和可观察后果。
- 写明触发输入或前置状态、错误分支及受影响的调用方，必要时引用关联代码位置。
- Important 只报违反合同或导致实际行为错误的问题，Nit 只报有明确收益的小问题。
- 最多报 3 条 Nit。同一根因合并报告，按影响排序。
- 不猜测，不引用未经核实的假设。证据不足时不列为发现。
