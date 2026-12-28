# Provider、模型与权限

## Sub-features

- Agent/Provider 选择：Claude、Codex、Qoder、OpenCode、Pi、Rotom、Antigravity；显示已安装版本、可用性和 CLI 选择。
- Rotom 身份：Rotom 是独立 Provider（`providerId: rotom`、默认 Profile `rotom:default`、运行时复用 `pi_rpc`），不是 Pi 的 Profile 别名；历史 `pi:rotom` 仍按 Pi 会话解析。菜单、侧栏、模型/权限缓存与分析筛选都应按 Rotom 归属。
- 模型与 Effort：按 Provider 列模型和推理强度，默认项、不可用/未读取状态；只影响下一条消息。
- 权限模式：Provider 自己的权限选项；`full_access` 是用户明确允许本机权限，不是更强隔离。跨 Provider 委派/发送按逐 (Provider, 档位) 有效效果比较（编辑、命令、网络、OS 沙箱）；Provider 不同本身不拒绝兼容组合，任一列更宽、未知或不可比才拒绝。
- 能力差异：恢复、fork/rewind、排队、steer、后台任务、slash 命令按 Provider 和版本显示支持或原因。
- 兼容性提示：CLI 版本过新/过旧、未验证或能力不匹配时明确说明，不假装对齐。

## How to get to it (user POV)

输入框底部点 Agent、Model、Effort 和「权限配置」控件选择；侧栏可按 Provider 筛选；无会话时可先选 Provider 再输入。切换后看控件标签和实际发送结果。

## 怎么验证

- 单测：`npx vitest run src/shared/permission-policy.test.ts src/daemon/delegate-target.test.ts src/daemon/session-messaging.test.ts src/daemon/message-approval.test.ts src/host-runtime/orchestration/orchestrator-agent-policy.test.ts src/renderer/rotom-provider.test.tsx src/renderer/conversation-handoff.test.ts src/renderer/session-restore.test.ts src/renderer/components/model-picker-options.test.tsx src/renderer/components/ProviderFilterMenu.test.tsx src/renderer/components/Pickers.test.tsx src/renderer/hooks/useIntegrations.compat.test.ts src/renderer/hooks/useIntegrations.model-identity.test.ts src/renderer/hooks/useIntegrations.agents.test.ts src/main/providers/session-capabilities.test.ts src/main/providers/session-permission-rules.test.ts src/main/agent-runner-options.test.ts`
- 渲染夹具：`node scripts/model-picker-ui-smoke.mjs`、`npm run test:provider-menu:ui`、`node scripts/session-capability-ui-smoke.mjs --models-only`。它们用合成 Provider 清单。
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，检查会话实际启动的 Provider 参数和模型。
- 核对副作用：发送后真实 Provider 进程/请求使用所选模型和权限；再次打开会话仍显示同一 provider/model/permission；权限拒绝或缺失 CLI 不发送且保留草稿。
- 真实 Provider 登录与额度路径需单独授权；未运行就写未验证，不用 fixture 代替。

## Gotchas

- 合成模型清单通过不代表本机已装或登录了该 CLI；真实发送需要 Provider 凭证。
- 运行中改模型/权限只对下一条消息生效，不能断言正在跑的轮次也改了。
- 有些 Provider 不支持权限提示、fork/rewind 或 steer；显示不支持/不可用是正确行为。
- 用 `src/main/bootstrap/run-fork-policy.test.ts` 检查普通分支、受管会话分支和编辑上一轮。在启动 Provider 前核对禁用列表和请求权限。Pi 和 Rotom 必须明确授权完全访问，撤权后不得继续复制。 检查多轮会话克隆时的附件和执行归属。源归档分片缺失或在握手期间变化，目标已有内容或暂存失败时，必须拒绝新分支并保留原数据。
- `full_access` 不绕过项目 trust/fingerprint，也不是沙箱；别写成隔离增强。
- CLI 版本更新后不要把正常版本误报成未验证；兼容性判断要有边界证据。
- 切换 Provider 后检查会话实际落盘配置；只换下拉标签不算切换成功。
- 不要把 Rotom 发给 Pi 的 profile 选择器，也不要把 `pi:rotom` 显示成 Rotom；两者会话池和身份不同。
- 历史 `pi:rotom` 只在可执行文件通过 Rotom 包来源校验时解析为 Pi 身份；仅同名或其它目录的未验证 launcher 返回不可用，普通 Pi Profile 不受影响。 配置禁用 Rotom 后，旧身份也不能启动 Rotom 或查询其目录，普通 Pi 仍可用。
- 默认和已保存的 Rotom 启动器在读版本、列模型、建分支、首发前都检查包来源。脚本内容变化后，不能复用旧目录查询进程或会话进程。 自定义旧 Pi 记录只有在规范路径摘要一致、包来源已验证且新 ID 无冲突时才提供对应 Rotom 选项，保留原索引用于历史读取。
- 在管理菜单分别添加、移除自定义 Rotom。只删选中来源的登记项，保留命令文件和历史会话。新旧登记并存时分别管理，迟到的扫描结果不得恢复已删除的选项。
- `scry-dev` 的 `none` 和 `--only` 必须隔离 Rotom，不能用 Pi 登录态代替 Rotom。`chat controls`、RPC 和界面都要匹配选定 Profile，多配置且无明确身份时拒绝代选。
- 受管历史 `pi:rotom` 或已验证自定义旧 Profile 读取自己的 `rotom_` 原生日志时仍按 Pi 身份；普通 Pi 不扫描或接管 `rotom_` 文件，同 UUID 双文件各取自己的来源。
- 历史归档不重复建会话。多个 Profile 共用原生 ID、旧 Pi 绑定已迁至 Rotom 时，旧归档不能再作为新 Pi 会话出现。未绑定的外部 Rotom 会话也不收录。
- 旧绑定 self-key 只有在受管 Rotom 或已验证旧 Profile 证明下才跟踪自己的 `rotom_` 日志；同号多文件或越界只让该会话标出具体不可用原因，不中止其他会话扫描。
- 同名 `auto_review` 等档位在不同 Provider 是不同审查器/效果，不能按 rank 自动映射；`full_access` 只能来自显式宿主配置。
- 旧版待确认消息在用户批准后仍按目标自身已有档位或 Provider 可执行默认档（Pi/Rotom 为 `full_access`）投递，不沿用发起方档位，也不得超过发起方有效权限。
