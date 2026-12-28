# 侧边会话（侧聊）

## Sub-features

- 创建：从主会话冻结一份快照，创建持久子会话；创建本身不发送消息。
- 独立运行：共用同一工作区，但对话、Provider/模型/权限控件是侧聊自己的。 模型目录和错误按 Provider、Profile 和目录隔离。重试不能覆盖用户已经选好的控件。
- 历史与布局：侧聊页签、历史侧聊列表和分页、最多 8 个页签；关闭页签只关视图，不停止子会话。
- 缩窄侧聊面板，核对模型名称仍可辨认，输入和发送不超出窗口。主对话归档后从设置打开，检查删除前的影响范围和关联侧聊。
- 状态：创建中/创建结果未知、首条发送待核对、运行中、需权限、需处理、原会话已删除。
- 级联：主会话存档会终止子会话运行；删除主会话会一并删侧聊记录和冻结快照。

## How to get to it (user POV)

在本地或托管主会话里打开右侧工作台，点 `＋` 选「创建侧边会话」。创建后在新页签输入并发送；`＋` 菜单里的「历史侧边会话」打开旧侧聊。

## 怎么验证

- 单测：`npx vitest run src/renderer/side-chat-create.test.ts src/renderer/side-chat-catalog.test.ts src/renderer/side-chat-surface.test.tsx src/renderer/side-chat-index.test.ts src/renderer/components/SideChatTabBody.test.tsx src/main/conversation-side-chat-creation.test.ts src/main/conversation-side-chat.test.ts src/main/conversation-side-chat-archive-termination.test.ts src/main/bootstrap/side-chat-create-deletion.test.ts`
- 真实 App/IPC：`npm run test:side-chat:ui`（先 build，再跑 `--dev-side-chat-only` 和 `--dev-side-chat-large-history-only`），另跑 `npx vitest run src/main/conversation-side-chat-stream.test.ts src/main/conversation-side-chat-steer.test.ts`。
- 隐藏 fixture `node scripts/side-chat-workspace-races-smoke.mjs` 只挂载 `useSideChatWorkspace` 验证竞态，不能代替真实 App。
- 核对副作用：点创建后子会话记录持久存在且没有发消息；重开还能从历史打开；快照停在指定轮次。
- 关掉页签后子会话仍在运行并能从历史重开；删除/存档主会话后子会话记录和运行按规则终止/清理，重启后不复活。

## Gotchas

- 创建按钮点完出现空白页不算通过；要核对持久子会话、冻结快照和重开读回。创建结果未知时只能只读核对，不能再点一次建第二个。
- 关闭页签不是停止运行；别把页签消失当成子会话已停止或删除。
- 侧聊不能嵌套创建，也不能切换工作区；共用文件不代表有独立写隔离。
- 首条发送未确认时要显示待核对，不能冒充新会话自动重发。
- 主会话或来源被删后，旧页签不能还显示成可发送；大历史下也要验证分页和恢复。
- 侧聊最后一条消息和快照归属要在重启后读回；不要只核对象数组条数。
- 在最窄工作台和最小窗口核实 Provider 名称确实可见、可点选。分别用 Pi 和 Rotom 各发送两轮，核实各自续接同一个原生会话。超过一页时，按运行 ID 检查全部历史且不重复。
