# Provider、模型与权限

## Sub-features

- Agent/Provider 选择：Claude、Codex、Qoder、OpenCode、Pi、Antigravity；显示已安装版本、可用性和 CLI 选择。
- 模型与 Effort：按 Provider 列模型和推理强度，默认项、不可用/未读取状态；只影响下一条消息。
- 权限模式：Provider 自己的权限选项；`full_access` 是用户明确允许本机权限，不是更强隔离。
- 能力差异：恢复、fork/rewind、排队、steer、后台任务、slash 命令按 Provider 和版本显示支持或原因。
- 兼容性提示：CLI 版本过新/过旧、未验证或能力不匹配时明确说明，不假装对齐。

## How to get to it (user POV)

输入框底部点 Agent、Model、Effort 和「权限配置」控件选择；侧栏可按 Provider 筛选；无会话时可先选 Provider 再输入。切换后看控件标签和实际发送结果。

## 怎么验证

- 单测：`npx vitest run src/renderer/components/model-picker-options.test.tsx src/renderer/components/ProviderFilterMenu.test.tsx src/renderer/components/Pickers.test.tsx src/renderer/hooks/useIntegrations.compat.test.ts src/renderer/hooks/useIntegrations.model-identity.test.ts src/renderer/hooks/useIntegrations.agents.test.ts src/main/providers/session-capabilities.test.ts src/main/providers/session-permission-rules.test.ts src/main/agent-runner-options.test.ts`
- 渲染夹具：`node scripts/model-picker-ui-smoke.mjs`、`npm run test:provider-menu:ui`、`node scripts/session-capability-ui-smoke.mjs --models-only`。它们用合成 Provider 清单。
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，检查会话实际启动的 Provider 参数和模型。
- 核对副作用：发送后真实 Provider 进程/请求使用所选模型和权限；再次打开会话仍显示同一 provider/model/permission；权限拒绝或缺失 CLI 不发送且保留草稿。
- 真实 Provider 登录与额度路径需单独授权；未运行就写未验证，不用 fixture 代替。

## Gotchas

- 合成模型清单通过不代表本机已装或登录了该 CLI；真实发送需要 Provider 凭证。
- 运行中改模型/权限只对下一条消息生效，不能断言正在跑的轮次也改了。
- 有些 Provider 不支持权限提示、fork/rewind 或 steer；显示不支持/不可用是正确行为。
- `full_access` 不绕过项目 trust/fingerprint，也不是沙箱；别写成隔离增强。
- CLI 版本更新后不要把正常版本误报成未验证；兼容性判断要有边界证据。
- 切换 Provider 后检查会话实际落盘配置；只换下拉标签不算切换成功。
