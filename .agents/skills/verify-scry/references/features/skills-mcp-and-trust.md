# Skills、MCP 与信任

## Sub-features

- Skills 清单：按当前 Provider 和 cwd 显示实际发现的 Skill，可按项目/用户来源筛选、搜索、刷新。
- MCP 清单：显示配置、运行状态、工具明细、auth 状态；支持测试、重新认证、刷新 live 状态。
- 手机查看 Pi 或 Rotom 的 MCP 状态时，与该 Provider 及其各配置的认证互斥。两者互不占用对方的认证锁，也不会把缺少运行状态写成已连接。
- MCP Guard/信任：扫描配置和执行目标，显示来源路径、信任标签、发现项和执行前校验结果。
- 自动信任政策：项目 MCP、Hook、plugin、recorder callback 首次与指纹变化重验 canonical cwd 和内容/executable 指纹，失败拒绝。
- 能力差异：Provider 不支持或未接入扫描时显示原因，不假装空清单。

## How to get to it (user POV)

左侧栏点「技能」或「MCP」打开能力弹窗；在 MCP 里点刷新、测试、重新认证、扫描；查看每个条目的来源路径和信任标签。需要信任的 Hook/plugin 在执行前显示/校验指纹。

## 怎么验证

- 项目续派在 `orchestration-authority-trust-lifecycle.test.ts` 覆盖受理与派发之间撤权、设备解绑、原生会话切换、消息关闭、接管和重启。确认未向 Provider 投递，丢失原授权时不重新签发。
- 单测：`npx vitest run src/renderer/components/CapabilitiesModal.test.tsx src/renderer/skill-load-evidence.test.ts src/renderer/hooks/useIntegrations.capabilities.test.ts src/main/normalize-skill-evidence.test.ts src/main/mcp-config.test.ts src/main/mcp-executable-fingerprint.test.ts src/main/mcp-execution-trust-config.test.ts src/main/codex-hook-trust.test.ts src/main/opencode-plugin-trust.test.ts src/main/bootstrap/mcp-trust-early-startup.test.ts src/daemon/host-process-trust-gate.test.ts src/daemon/orchestration-trust-gate.test.ts src/daemon/orchestration-authority-delegation.test.ts`
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，并用临时 cwd 放项目 Skill/MCP 配置，核对清单来自 Provider 真实发现。
- 核对副作用：项目 MCP 修改后 Provider 会话配置确实变化；MCP 测试/认证后的状态持久化，重启仍正确；失败不写成成功。
- 信任指纹变化、canonical cwd 变化或 executable 被替换时必须重新校验并禁止复用旧授权；校验失败才拒绝执行，校验通过可按政策自动放行并标 `source: auto`，不能显示成用户批准。
- 跑 `src/daemon/orchestration-trust-gate.test.ts`。核对受理之后工具入口或父目录的符号链接改变、PATH 前序目录新增同名工具、原来缺失的命令出现时，旧请求拒绝派发。配置与目标都不变时仍可复用已核验的结果。
- 分别看支持、unsupported、读取失败、来源为空、live 未捕获或只有配置的 MCP。

## Gotchas

- 弹窗出现的名字或工具列表可能来自缓存/配置；不能把它当会话里真的注入成功。核对 Provider 会话启动参数、配置和实际调用。
- 自动信任必须在首次执行和指纹变化时重验；把自动放行显示成用户批准违背权限语义。
- 委派与委派唤醒的授权基线只在进程内保留且不可重建，普通运行基线可持久化重载；缓存压力不能挤掉前者，重启后缺失基线必须 fail closed（后台 wake 在提交前先复制原授权基线，提交后崩溃重启可直接消费待发任务；源基线仅进程有效时只复制进程内副本不落盘，目标短暂落盘失败由下次启动从源已存基线补齐或 fail closed，重复上报也可补齐旧缺失基线，提交被拒则释放该复制，均不得用当前配置补签）。回收只跟随已提交的委派失败、会话删除/撤回、结果已消费且引用它的唤醒已终止；未落库、提交不明、未发首轮、未消费结果和迟到后台唤醒期间都保留，不能按 LRU、时间或首轮自然结算清理。进程内删除旧委派后同一确定性身份重新受理是新实例，可捕获自己的基线；重启前旧实例的丢失标记仍须拦截。
- Provider 不支持能力或扫描未接入时要显示不支持/未读取，不能显示空列表或零风险。
- 不要把内部错误类名/原始 IPC wrapper 当作用户解释；保留可操作原因。
- 这里是只读观测与信任记录，不是安全沙箱；别宣称获批工具受隔离。
- 刷新 Skills/MCP 失败要保留上次清单并标失败，不能清空成零个。
