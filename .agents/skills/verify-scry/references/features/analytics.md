# 分析页

## Sub-features

- 两个标签：`性能`（LLM 性能图表和覆盖率）和 `成本与用量`（成本、credits、用量表）。
- 时间范围：7/30 天等范围切换，刷新和读取失败重试。
- 用量汇总：token、cost、duration、工具/MCP 调用、文件足迹，按 Agent → 模型分组；模型/Provider/每日 Provider 行都带同一 Agent/网关身份，Rotom 与 Pi 不混并。
- Credit 证据：Qoder/Pi 等来源的 credits 去重，原生/记录证据只计一次并标明来源。
- 缺失语义：不可用、部分数据、estimated/inferred 与零值分开。

## How to get to it (user POV)

点左侧栏「分析」进入页面；顶部在「性能」「成本与用量」间切换，选范围，点刷新。表格里看各模型/Provider 的用量和耗时。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/analytics-data.test.ts src/renderer/components/analytics-perf-charts.test.tsx src/renderer/components/AnalyticsView.credits.test.tsx src/renderer/components/llm-performance-data.test.ts src/main/billing-ledger.test.ts src/main/credit-ledger.test.ts src/main/pi-credit-projection.test.ts src/main/pi-credit-usage.test.ts src/main/qoder-credits.test.ts`
- 真实存储夹具：`node scripts/analytics-credits-ui-smoke.mjs`。它用临时真实 SQLite 和归档，不调 Provider、不联网；断言原生/记录 credits 不重复计数。
- App 端到端：在 test 实例跑真实/受控轮次（写临时 `userData`），刷新分析页，核对读取的 usage ledger/归档与界面数字一致；再重开页面确认刷新不沿用旧 credits。
- 无结果轮次、重复回放、模型级 usage 和 credits 行都要各核对一次；刷新失败保留旧数据但标明失败。
- 没有数据的来源显示不可用/无数据，不显示为零；仍缺 Provider 证据的路径标未验证。

## Gotchas

- 这个 UI fixture 有真实 SQLite/归档但没有 Provider 和网络；通过它只能证明聚合和界面，不能证明采集链完整。
- 历史上刷新会重用过期原生 credits；验证必须刷新后再断言值，不能只看首次加载。
- 原生和记录到的 credit 可能重复计；同 span 回放也不能翻倍。
- 结果缺失的轮次不能被漏掉；`unavailable` 不能画成 0 或已收敛。
- 数字对不上时先查去重、时间范围和来源，不要改断言或扩大过滤来凑结果；核对 byProvider/dailyByProvider 与 totals 守恒，Rotom 和 Pi 共用 `pi_rpc`/`openai` 时也要分开。
- 只读旧 fixture 截图不够；刷新后用同一临时 SQLite 读回汇总再对一遍。
