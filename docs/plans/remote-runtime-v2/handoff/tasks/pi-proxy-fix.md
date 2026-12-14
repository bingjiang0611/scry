# PR #298（Pi 代理）返工提示词（搁置，维护者说先不管）

W33-B 的 `6e7ad2748` 已把代理变量透传过 supervisor 两跳；本返工针对 #298 自己的回环保护缺陷，恢复前先核对 #298 是否还有必要。

/goal Pi 代理开关返工：修好回环保护在小写 no_proxy 下失效的问题，在 exec/pi-env-proxy（PR #298）上追加提交。不合并。

问题（核验方已复现）
`completeLoopbackBypass` 只改一个变量：NO_PROXY 非空就改 NO_PROXY，否则改 no_proxy。但 Node 内置 fetch 在 `NODE_USE_ENV_PROXY=1` 时走 undici 的 EnvHttpProxyAgent，读取顺序是 `no_proxy ?? NO_PROXY`：只要小写变量存在（哪怕是空串），就只看小写。核验方用 bf64dd0b 的函数加 undici 7 实测，代理指向死端口，请求 127.0.0.1 上的本地服务：
- 只有 NO_PROXY=example.com：补全后通过；
- NO_PROXY 和 no_proxy 都是 example.com（很常见的写法）：只补了 NO_PROXY，结果 ECONNREFUSED；
- no_proxy 是空串、NO_PROXY 未设：补进了 NO_PROXY，结果 ECONNREFUSED。

要求
1. 判定和补全按变量逐个做，不按两者的并集：
   - NO_PROXY、no_proxy 中，凡是存在的（hasOwn，空串也算），各自缺哪条回环地址就补哪条，原值保留，追加在后面；
   - 两个都不存在时，只创建 NO_PROXY；
   - 用户显式设置了 `NODE_USE_ENV_PROXY`（含 0）时仍然什么都不改。
2. 先红后绿，报告写负向对照：
   - 单测新增两种情况（两者同值；no_proxy 为空串），断言两个变量各自的最终值；
   - 再加一条行为测试，证明请求真的绕开了代理：用 `piRpcEnvironment` 产出的环境构造 undici `EnvHttpProxyAgent`（undici 已是直接依赖），代理指向一个必然拒绝连接的本地端口，请求一个 127.0.0.1 上的临时 HTTP 服务；修复前这个测试必须失败。测试结束要还原 `process.env`，监听只绑 127.0.0.1。
3. 验收：
   - typecheck；
   - `main-import-boundary --strict`，可达模块数必须仍是 192；
   - `src/main/providers` 的测试；
   - 全量 vitest。全量如果失败，只允许单独重跑一次，两次结果都写进报告。
4. 更新 `docs/plans/remote-runtime-v2/handoff/reports/pi-env-proxy.md`，第一行保持「状态：待核验」，加一节「返工」。推送后用 `git ls-remote` 读回 SHA。

说明：CI 的 packaged-electron（1、2、3）在 main e4913f06 上以相同错误失败（CSP 拦截 WebAssembly、agentMenu 超时、picker 锚点断言），不是本 PR 引起的，本轮不处理，报告里注明即可。

规则
- 不 rebase，不 force push，只在 `exec/pi-env-proxy` 自己的 worktree 里改。
- 不改用户的 shell 配置和代理设置。不用 `--no-sandbox`、`pkill`、`killall`。不合并，不 approve。

回复我：最终 SHA、负向对照、测试结果。
