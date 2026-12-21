# Agent 额度页

## Sub-features

- 每个 Agent 的额度卡片：模型/周期、剩余百分比与绝对数量、重置倒计时；统一中性样式，不用告警色区分低额度或已用尽。
- 来源与时间：区分查询结果与采样结果，显示来源和查询/观察时间。
- 状态：可用与部分数据不完整显示为卡片；不可用的 Agent 完全不展示，全部不可用时显示「暂无可用的 Agent 额度，请稍后刷新重试。」；未提供、已过期请刷新保持中性显示，不会把未知显示成 0。
- 刷新：打开额度页或顶栏浮层时立即显示上次完成的额度快照（保存在渲染端本地缓存，顶部标出上次查询时间），同时后台重新查询各 Agent，不在后台轮询。快照先占位再原地更新，避免骨架和逐张插入造成跳动；首次没有缓存时才显示加载态，慢的 Agent 不阻塞其他结果。手动刷新失败时保留上次结果和查询时间。
- 隔离：每个 Provider 账号授权独立（Claude、Codex、Qoder、OpenCode、Antigravity）；不跨账号复用凭据或实时结果。本地缓存只用于继续刷新前的占位，必须带上原查询时间。

## How to get to it (user POV)

本机会话右上角点「Agent 额度」，在摘要和右侧工作区按钮前。点浮层外或按 Esc 关闭，仍留在会话。点「查看额度详情」或左下角「工作台 → 额度」打开完整页。远端会话不显示本机额度按钮。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/QuotaView.test.tsx src/renderer/hooks/useAgentQuotas.test.ts src/main/quota src/main/pi-credit-projection.test.ts src/main/qoder-credits-identity.test.ts`
- 真实 App：`npm run build && node scripts/electron-security-smoke.mjs --dev --quota`。隔离实例走顶栏、刷新、Esc/外部点击关浮层、详情与返回；核对深浅主题下的焦点、窗口内定位、草稿和无凭据状态。再次打开浮层应立即出现上次快照并标明正在刷新，刷新完成后卡片原地更新；首次无缓存时已完成 Agent 先出现，慢 Agent 不占住整页。
- 授权 Provider 的测试只用隔离 HOME/凭据；不能登录真实账号或复制真实凭据。未获授权时写未验证。
- 核对副作用：刷新确实向额度来源查询并更新 `observedAt`；过期/采样数据显示「请刷新」，不会当实时值。
- 局部失败保留其他 Provider 的数据；不可用的 Provider 不展示；部分数据、未提供分别显示；账号隔离测试确认不拿另一个账号的额度。

## Gotchas

- 额度是外部账号状态，不是本地用量累计；不能根据本地 token 算一个假额度。
- 未登录、授权失败、部分数据、已过期不可合并成「0%」或「已用完」。
- 刷新后若还用旧时间戳/旧 credits，就是假刷新；核对来源和观察时间。
- 测试 HOME 不登录任何 Provider；真实额度查询需要用户授权和网络。
- Credits 的账号/作用域不同，不能用单账号结果代表所有 Provider。
- 额度刷新失败要保留可操作说明和上次时间，不要显示成新的可用值。
- 逐 Provider 查询会一次增加多条 IPC 记录；只看是否重新查询，不要把调用次数固定成 1。
- 本地缓存只是上次快照：必须保留原查询时间并立刻发起刷新，不能把旧值当作本次查询结果。
