# Agent 额度页

## Sub-features

- 每个 Agent 的额度组：模型/周期、剩余额度、距重置、额度不足提示。
- 来源与时间：区分查询结果与采样结果，显示来源和查询/观察时间。
- 状态：可用、部分数据不完整、不可用、未提供、已过期请刷新；不会把未知显示成 0。
- 刷新：手动刷新更新查询时间和数据；失败保留原因。
- 隔离：每个 Provider 账号授权独立，Pi 显示本机配置；不跨账号复用额度。

## How to get to it (user POV)

点左侧栏「额度」进入 Agent 额度页，按 Provider 分组看剩余额度和重置时间；需要更新时点「刷新额度」。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/QuotaView.test.tsx src/main/quota/query.test.ts src/main/quota/oauth.test.ts src/main/quota/codex-claude.test.ts src/main/quota/qoder.test.ts src/main/quota/antigravity.test.ts src/main/pi-credit-projection.test.ts src/main/qoder-credits-identity.test.ts`
- 真实 App：test 实例打开额度页；未登录/无凭据的 Provider 显示不可用或空态，不用本地 token 估算额度。
- 授权 Provider 的测试只用隔离 HOME/凭据；不能登录真实账号或复制真实凭据。未获授权时写未验证。
- 核对副作用：刷新确实向额度来源查询并更新 `observedAt`；过期/采样数据显示「请刷新」，不会当实时值。
- 局部失败保留其他 Provider 的数据；部分数据、不可用、未提供分别显示；账号隔离测试确认不拿另一个账号的额度。

## Gotchas

- 额度是外部账号状态，不是本地用量累计；不能根据本地 token 算一个假额度。
- 未登录、授权失败、部分数据、已过期不可合并成「0%」或「已用完」。
- 刷新后若还用旧时间戳/旧 credits，就是假刷新；核对来源和观察时间。
- 测试 HOME 不登录任何 Provider；真实额度查询需要用户授权和网络。
- Credits 的账号/作用域不同，不能用单账号结果代表所有 Provider。
- 额度刷新失败要保留可操作说明和上次时间，不要显示成新的可用值。
