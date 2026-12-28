# 分析页

## Sub-features

- 两个标签：`性能`（LLM 性能图表和覆盖率）和 `成本与用量`（成本、credits、用量表）。
- 时间范围：7/30 天等范围切换，刷新和读取失败重试。
- 用量汇总：token、cost、duration、工具/MCP 调用、文件足迹，按 Agent → 模型分组；模型/Provider/每日 Provider 行都带同一 Agent/网关身份，Rotom 与 Pi 不混并。
- `src/main/span-ledger.test.ts` 核对覆盖统计与缓存统计都包含全部已注册的 Provider。没有使用记录的行仍需保留，Rotom 和 Pi 的轮次、缓存读写与未知计数各自归属。
- Qoder 原生、Pi 和 Rotom 的 Credits 按 Agent 分行，成本提示标明对应的计量来源。旧 `pi:rotom` 仍归 Pi。
- 缺失语义：不可用、部分数据、estimated/inferred 与零值分开。

## How to get to it (user POV)

点左侧栏「分析」进入页面；顶部在「性能」「成本与用量」间切换，选范围，点刷新。表格里看各模型/Provider 的用量和耗时。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/analytics-data.test.ts src/renderer/components/analytics-perf-charts.test.tsx src/renderer/components/AnalyticsView.credits.test.tsx src/renderer/components/llm-performance-data.test.ts src/main/billing-ledger.test.ts src/main/credit-ledger.test.ts src/main/pi-credit-projection.test.ts src/main/pi-credit-usage.test.ts src/main/qoder-credits.test.ts`
- 运行 `node scripts/analytics-credits-ui-smoke.mjs`，用临时 SQLite 和归档核对重复写入、刷新与重开后的金额和来源。此夹具离线运行，不调用 Provider。
- 运行固定基准时，`analytics.stats` 同时核对覆盖率与缓存复用的 Provider 名单。候选须有包含 Rotom 在内的 7 个不同来源，240 轮全部属于 Codex。旧基线可以没有 Rotom，重复、缺失和错误归属都会失败。
- App 端到端：在 test 实例跑真实/受控轮次（写临时 `userData`），刷新分析页，核对读取的 usage ledger/归档与界面数字一致；再重开页面确认刷新不沿用旧 credits。
- 无结果轮次、重复回放、模型级 usage 和 credits 行都要各核对一次；刷新失败保留旧数据但标明失败。
- 没有数据的来源显示不可用/无数据，不显示为零；仍缺 Provider 证据的路径标未验证。

## Gotchas

- 这个 UI fixture 有真实 SQLite/归档但没有 Provider 和网络；通过它只能证明聚合和界面，不能证明采集链完整。
- 历史上刷新会重用过期原生 credits；验证必须刷新后再断言值，不能只看首次加载。
- 原生和记录到的 credit 可能重复计；同 span 回放也不能翻倍。
- 同一 Qoder 网关可能有多行。逐行核对 Agent、网关与每日金额，合计所有行再对总额。共用会话 ID 的外部轮次没有受管归档时不计入。
- 手机模型明细用 Qoder 的 Provider 行，逐行保留 Agent、网关、轮次及估算标记，避免再计入同一笔模型用量。跑 `src/shared/tool-panel.test.ts` 核对非零、零和未知费用，未知行只在 Provider 列表保留。
- 用 `python3 -B apps/ios/Checks/catalog-refresh.py --require-isolation` 核对模型图和明细共用的来源文案。即使网关与 Provider 同名，标题只写模型时也应显示网关。Qoder 已在标题显示，同名来源只显示一次。
- 手机「按 Provider」按 Agent 和网关分行。核对同一 Provider 下的 Pi 和 Rotom 恰好有 12 组时无截断提示，13 组时标题提示「已显示前 12 条」。仅在主机标记截断时显示实际返回的行数，费用汇总仍取主机总额。
- 核对混合计费时的估算和推断条数，以及费用图与明细中的估算符号。有输入或输出 Token 的记录数只显示一次，不能用它推断缓存或推理字段的覆盖率。
- 结果缺失的轮次不能被漏掉；`unavailable` 不能画成 0 或已收敛。
- 数字对不上时先查去重、时间范围和来源，不要改断言或扩大过滤来凑结果；核对 byProvider/dailyByProvider 与 totals 守恒，Rotom 和 Pi 共用 `pi_rpc`/`openai` 时也要分开。
- 只读旧 fixture 截图不够；刷新后用同一临时 SQLite 读回汇总再对一遍。
