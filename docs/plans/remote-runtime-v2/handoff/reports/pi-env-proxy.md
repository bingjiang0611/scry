状态：待核验

# Pi 代理开关与回环保护

分支 `exec/pi-env-proxy`，工作树 `~/work/scry-pi-env-proxy`，基线 `origin/main` = `e4913f06`。
来源：维护者本机 `claude/scry-performance-optimization-46ngcf` 工作区里的未提交改动，已导出为 patch
（`~/.local/state/scry-handoff-evidence/pi-env-proxy/pi-env-proxy.patch`，sha256 `475a3d4b25a1ba58d1ae5981f2b70bb2769091b3c3ddafcf245a33dcc52c745a`），
原工作区这两个文件已恢复，`git status` 为空。

## 结论

`NODE_USE_ENV_PROXY=1` 的注入范围从只对 Rotom 扩大到所有 Pi profile，并在 Scry 自己打开这个开关时，
只在该子进程环境里补齐 `NO_PROXY` 的回环条目，避免指向 `127.0.0.1` 本地网关的 profile 被送进代理。
用户显式设置 `NODE_USE_ENV_PROXY`（含 `0`）时不动任何变量。

真机上 `pi -p` 这条运行路径本身就认 `HTTP(S)_PROXY`，开关前后没有观察到行为差异；开关真正影响的是
登录/换 token 那类走 Node 内置 `fetch` 的路径。这一点在下面「真机验证」里如实列出，不把开关说成修复了运行失败。

## 改动

| 位置 | 内容 |
|---|---|
| `src/main/providers/pi-runtime.ts` | `enableRotomNodeEnvProxy(profile, env)` → `enableNodeEnvProxy(env)`；去掉 `isRotomLauncher` 限制；新增 `completeLoopbackBypass`，只在 Scry 自己打开开关时补充 `NO_PROXY`/`no_proxy` 的 `localhost`、`127.0.0.1`、`::1`，已有值保留并追加在后 |
| `src/main/providers/pi-environment.test.ts` | 用例改名并补负向对照：非 Rotom profile 有代理时打开开关；显式 `0` 不被覆盖；无代理变量不注入；开关打开时回环补进 `NO_PROXY` 且原值保留；用户显式设置开关时 `NO_PROXY` 不被改动 |

设计取舍：

- 补回环只改子进程环境，不改用户的 shell 配置和代理设置。
- 只有 Scry 自己打开开关时才补；用户显式设置时完全不介入，保留用户意图。
- 已有条目按逗号切分、去空白、大小写不敏感比较；缺哪条补哪条，不重排、不去重已有内容。

## 验证

| 项 | 命令 | 结果 |
|---|---|---|
| typecheck | `npm run typecheck` | 通过（node + web，exit 0） |
| 导入边界 | `node scripts/main-import-boundary.mjs --strict` | `reachable=192`，与基线一致 |
| Provider 测试 | `npx vitest run src/main/providers` | 86 文件通过 / 2 跳过；845 用例通过 / 5 跳过 |
| 全量单测 | `npm run test:unit` | 1007 文件通过 / 8 跳过；7264 用例通过 / 11 跳过；0 失败（`job9`，第二次全量） |

### 先红后绿

实现回退（`git stash push -- src/main/providers/pi-runtime.ts`）、只留测试时：

```
Test Files  1 failed (1)
     Tests  2 failed | 4 passed (6)
```

失败的是「非 Rotom profile 打开开关」和「回环补进 NO_PROXY」两组断言。恢复实现后：

```
✓ src/main/providers/pi-environment.test.ts (6 tests)
     Tests  6 passed (6)
```

### 全量单测与一次负载相关的假失败

第一次全量（`job8`，`exit 1`）报 2 个失败，都不在改动路径上，且都在并行负载下（1015 文件并发、collect 144s）：

| 失败用例 | 表现 | 排除负载后单跑 |
|---|---|---|
| `src/renderer/components/MarkdownLayout.test.tsx` | real Chromium 用例 75836ms 超时 | 通过（2373ms） |
| `src/main/providers/pi-run-diagnostics.integration.test.ts` → `transport-exit` | 真实 RPC 子进程 `code=2` 提前退出 | 通过（529ms），该文件 5/5 |

两个文件单独复跑 6/6 通过后，第二次全量（`job9`）0 失败。按仓库规则：先保留原始日志，再看负载，排除负载后单独重跑，不复用重跑碰运气。
原始日志：`/var/folders/71/63c2dtfs6w374hwts86tggyc0000gn/T/pi-background-501/78608-job8-4a4fe5da.log`（`job9` 同目录）。

### 负向对照（单测层面）

| 对照 | 期望 | 结果 |
|---|---|---|
| 非 Rotom 的 Pi profile + 有代理变量 | 注入 `NODE_USE_ENV_PROXY=1` | 通过 |
| 同上 + 显式 `NODE_USE_ENV_PROXY=0` | 保持 `0` | 通过 |
| 无代理变量 | 不注入 | 通过 |
| 开关打开 + `NO_PROXY=example.com` | `example.com,localhost,127.0.0.1,::1` | 通过 |
| 开关打开 + 无 `NO_PROXY` | `localhost,127.0.0.1,::1` | 通过 |
| 开关打开 + `no_proxy` 已有值 | 追加到 `no_proxy`，保留原值 | 通过 |
| 开关打开 + `NO_PROXY` 已含三条 | 原样不变 | 通过 |
| 用户显式设置开关 | `NO_PROXY` 不被创建或修改 | 通过 |

## 真机验证

对象：`$SCRY_TEST_HOME`（`~/scry-test-home`）里的 Pi，provider `openai-codex`，`pi 1.9.0`。
每轮一个短语提示，只记退出码与是否走代理，不记 token。

| 场景 | 代理变量 | 开关 | 结果 |
|---|---|---|---|
| A | 死端口 `127.0.0.1:9` | 无 | exit 1，`ECONNREFUSED 127.0.0.1:9` |
| B | 死端口 `127.0.0.1:9` | `1` | exit 1，`ECONNREFUSED 127.0.0.1:9` |
| C | 真代理 `127.0.0.1:10808` | `1` | exit 0，`OK` |
| D | 真代理 `127.0.0.1:10808` | 无 | exit 0，`OK` |
| E | 全部清除 | 无 | exit 1，`ECONNRESET` |

结论：

- A 与 B 都是死代理报错，说明这条 `pi -p` 运行路径在没有开关时就已经按 `HTTP(S)_PROXY` 走；开关不改变这条路径。
- C 与 D 都成功，进一步印证开关对运行路径没有可观测差异。
- E 证明无代理时直连失败，代理是必要条件。

因此本 PR 的收益是 **一致性与回环保护**，不是「修好了运行失败」。之前登录从 403 到成功的那次对比同时改了
代理变量和开关，不能单独归因给开关，这里不据此声称开关修复了登录。

## 未验证 / 风险

- Scry App 真实链路未跑：本次只验证到 CLI 层和 `piRpcEnvironment` 的单元级环境构建。App 由 launchd 启动，
  其自身环境里没有代理变量（维护者机器实测），因此开关在 App 里是否有代理可用取决于用户如何提供环境。
- Node 版本依赖：`NODE_USE_ENV_PROXY` 只在 Node ≥24 生效；更低版本该变量惰性，未单独复现。
- 回环补齐是「缺就补」，不做 CIDR 或端口级判断；`NO_PROXY` 里写成 `.localhost`、`127.0.0.0/8` 之类的情形
  仍会被判定为未覆盖而追加精确条目。追加不影响正确性，但列表会更长。
- 运行路径是否还有其他 transport（WebSocket）依赖开关，未在真机上分离验证。

## Agent 使用

- 需要复现环境：`~/.config/agent-config/scry-test-home.sh`（`env` / `login <cli>` / `status`），隔离 HOME 为 `~/scry-test-home`。
- 复跑本 PR 的门禁：`npm run typecheck`、`node scripts/main-import-boundary.mjs --strict`（应为 192）、
  `npx vitest run src/main/providers`、`npm run test:unit`。
- 真机复跑：`env HOME=$SCRY_TEST_HOME HTTPS_PROXY=<proxy> HTTP_PROXY=<proxy> NODE_USE_ENV_PROXY=1 pi -p "只回复 OK"`，
  把死端口代理当作「是否真的走代理」的判别器，不需要读 token。
