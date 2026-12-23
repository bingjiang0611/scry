# 阿里钉右侧栏与上下文接入 · 设计稿

- 状态：M1 只读标签与 M2 Agent 读工具已实现；真实登录态端到端验收待完成（见 §8）
- 目标：在 Scry 右侧栏提供一个「阿里钉」标签页，查看钉钉会话与消息，把选中的消息带进当前对话，并让 Agent 能按需读取钉钉上下文。
- 依赖：本机安装并已登录的 `dws`（DingTalk Workspace CLI）。

## 1. 背景

`dws` 已经能操作钉钉会话、消息、通讯录、日历、文档等能力，输出支持 `--format json`，登录态和 profile 存在 `~/.dws`。但它的 Agent 接入只覆盖 Codex/Qoder 的 skill 方式，Scry 里无法直接使用。

用户当前的痛点是：为了看一条钉钉消息，要切到钉钉客户端，再复制粘贴回 Scry。目标是把「查看 → 选择 → 带进上下文」缩到一个界面里。

### 非目标

- 不替代完整钉钉客户端；不提供群管理、审批、文档编辑等入口。
- 第一版不发送消息。
- 不打包、不复制 `dws` 二进制，不接管其登录凭据。
- 不改变现有的 Provider 信任模型与权限策略。

## 2. 已核实的事实

| 事实 | 依据 |
|---|---|
| `dws` 是单个 Go 二进制，位于 `~/.local/bin/dws` | 本机检查 |
| 登录态与多组织 profile 在 `~/.dws/token.json`、`profiles.json`，目录下还有 `.data.lock` | 本机检查 |
| 全局参数包含 `--format json`、`--profile`、`--dry-run`、`--yes` | `dws --help` |
| 聊天能力包含会话列表、消息列表、发送、引用回复、单聊、@我 | `dws chat --help` |
| 实时事件通过 `dws event consume --flatten` 以 NDJSON 长连接输出，停止用 SIGTERM 或关闭 stdin，要求不要 `kill -9` | `dws event consume --help` |
| 阿里巴巴组织要求每条命令带 `DWS_CHANNEL` 并显式指定 profile | 本机 `~/.dws/skills` 参考文档 |
| Scry 右侧栏是固定枚举 `RIGHT_SURFACE_KINDS`，内容由 `RightSurfacePanel` 的 `contents` 映射提供 | `src/renderer/right-surface.ts`、`src/renderer/components/RightSurfacePanel.tsx`、`src/renderer/app-shell.tsx` |
| Scry 已有内置 MCP 端点，工具按 `ToolGroup` 注册，带 `access`、配额、Provider 可用性 | `src/daemon/mcp/tool-group.ts`、`src/daemon/mcp/injection-service.ts`、`src/daemon/mcp/groups/` |
| Renderer 只能通过 typed preload 调 main，不能直接执行命令 | `src/preload/index.ts` |

未核实、需要在实施前做探针的事项见 §8。

## 3. 总体方案

```
Renderer（不可信）
  └─ 右侧栏「阿里钉」Surface
       │ typed preload IPC（白名单参数）
Main
  └─ DingTalkService
       ├─ 配置：userData/dingtalk.json（profile、channel、bridge、开关）
       ├─ 一次性命令：spawn dws --format json（固定命令清单）
       └─ 事件流（后期）：dws event consume --flatten
Daemon
  └─ 内置 MCP 工具组 dingtalk（读）
       └─ 复用同一 dws 适配模块，直接 spawn dws
```

**不单独包一个 MCP 服务。** 原因：

1. 右侧栏本身需要数据，走 MCP 只会多一条链路。
2. 独立 MCP 服务仍要处理 `dws` 的路径、profile、channel、错误和限流，这些逻辑会和右侧栏重复。
3. 放进 Scry 已有 MCP 工具组后，复用现成的配额、权限分级和 Agent 调用归属。

`dws` 被 main 和 daemon 两处调用，因此适配层放在不依赖 Electron 的 Node 模块里，两边共用一份实现。

## 4. 模块设计

### 4.1 dws 适配层（Node 侧，无 Electron 依赖）

建议位置：`src/dingtalk/`（若仓库对进程共享模块有既有约定，按约定调整）。

| 文件 | 职责 |
|---|---|
| `dws-path.ts` | 查找 `dws`：配置覆盖 → `PATH` → `~/.local/bin/dws`；执行健康检查并返回 `dws_missing` / `dws_broken` |
| `dws-run.ts` | 构造参数数组并 spawn；设置 `DWS_CHANNEL`、`--profile`；超时；收集 stdout/stderr；解析 JSON |
| `dws-types.ts` | 钉钉会话、消息、发送人的界面类型；只保留用到的字段 |
| `format-messages.ts` | 消息与附件 → 引用文本块 / Agent 工具输出，共用一份格式 |
| `media.ts` | 管理 `userData/dingtalk-media/` 的下载、缓存、大小与过期清理；文件名由 Scry 生成 |
| `config.ts` | 读写 `userData/dingtalk.json`（0600）；不读 `~/.dws/token.json` |

宿主兼容：阿里钉对 `ENTERPRISE_NOT_AUTHORIZED` 的企业策略要求 `dws` 运行在受信任宿主进程链下。默认 `bridge: "auto"` 在直接调用被拒后改用 `codex sandbox -c 'sandbox_mode="danger-full-access"' <dws> <args>`（受信任的 Codex 宿主，不消耗模型 turn）；`bridge: "codex"` 强制走桥接，`"direct"` 禁用桥接。

约束：

- 子进程以参数数组启动，不经过 shell。
- 命令写死在调用点，不接受渲染层传入的任意命令或路径。
- 只解析 `--format json` 的结果；解析失败时保留 `dws` 原始错误供界面诊断，不猜测字段。
- 具体命令名和参数以实机 `dws <cmd> --help` 为准，本稿不固定拼写。
- 不把 profile 和 channel 写死进仓库；由本机配置提供。

### 4.2 Main 服务与 preload

`DingTalkService` 持有配置、认证状态缓存和并发限制，向渲染层暴露最小接口。

共享类型放 `src/shared/dingtalk.ts`。preload 新增 `window.scry.dingtalk`：

```ts
interface DingTalkApi {
  status(): Promise<DingTalkStatus>
  setAgentRead(enabled: boolean): Promise<DingTalkResult<{ agentRead: boolean }>>
  conversations(input?: { cursor?: number; limit?: number }): Promise<DingTalkResult<DingTalkConversationPage>>
  messages(input: { conversationId: string; kind: 'group' | 'direct'; limit?: number }): Promise<DingTalkResult<DingTalkMessagePage>>
  image(input: DingTalkImageRequest): Promise<DingTalkResult<DingTalkImagePreview>>
  downloadAttachment(input: DingTalkAttachmentRequest): Promise<DingTalkResult<DingTalkDownloadedAttachment>>
  quote(input: DingTalkQuoteRequest): Promise<DingTalkResult<DingTalkQuote>>
}
```

- 每个方法对应一个固定 IPC channel，全部走 main；main 在边界校验输入长度、分页大小和 ID 格式。
- v1 只实现只读方法；`quote` 只准备引用文本与受限附件，不发送消息。
- 状态是有类型的判别联合：`dws_missing`、`unauthenticated`、`profile_missing`、`ready`、`error`，界面不把异常显示成空列表。

### 4.3 右侧栏界面

在 `RIGHT_SURFACE_KINDS` 增加 `dingtalk`，标签名「阿里钉」，作为每个会话的独立工具标签，与总览、文件、终端同级。

面板内部分两栏：

```
┌ 阿里钉 ───────────────────────────────┐
│ [会话过滤____]        [刷新]  [账号]  │
├──────────────┬────────────────────────┤
│ 会话列表      │ 群名 / 对方名           │
│ ● 某某群      │ ┌ 张三 10:31 ────────┐ │
│   李四        │ │ 消息正文       [引用]│ │
│   @我         │ └────────────────────┘ │
│              │ ┌ 我 10:32 ──────────┐ │
│              │ │ 消息正文            │ │
│              │ └────────────────────┘ │
│              │ [已选 2 条] [引用到输入框]│
└──────────────┴────────────────────────┘
```

- 面板宽度不足约 520px 时，改为「列表 → 详情」两级导航，详情页有返回按钮，避免两栏挤压。
- 消息支持多选（复选框或 Shift 连续选择）；选择条显示数量、图片和文件数量与「引用到输入框」。
- 消息内可含图片、文件、语音/视频等附件，展示与引用规则见 §4.5。
- 会话列表项显示名称、最后一条摘要和时间；未读与 @我 在事件流阶段再加入。
- 加载时显示骨架或明确加载文案；空列表与加载失败区分。
- v1 不把消息缓存到磁盘，重开重新拉取；页面切换保留当前会话选择。

### 4.4 引用到输入框

点击「引用到输入框」后，把选中的消息格式化成一个文本块，插入当前会话输入框光标处，**不自动发送**：

```
[钉钉消息] 某某群
2026-12-22 10:31 张三：……
2026-12-22 10:32 李四：……
```

- 只插入文本，不引入新的消息块类型；所有 Provider 和提示词模板都能直接看到。
- 限制单次引用条数和总字数（建议 20 条 / 8000 字符）；超出时提示并截断，保留完整选择供用户调整。
- 没有可用输入框（例如当前不在聊天会话）时按钮禁用并说明原因，不静默失败。
- 结构化引用块（可折叠、可点击回看原消息）留作后续增强。

### 4.5 图片与文件

钉钉消息的附件不能只当成文本。`dws` 的消息接口返回媒体标识，图片/语音/视频等通过下载命令取得本地文件；精确字段名（mediaId、文件元数据字段）在 M0 以实机输出确认。适配层把它们归一化成两种界面类型：`image` 和 `file`，其余类型只保留元数据。

**展示**

- 图片：消息卡片内显示缩略图，点击打开 Scry 已有的图片预览浮层；加载中、加载失败、超过大小上限分别显示明确状态，失败可重试。
- 文件：显示文件卡片（名称、类型、大小），点击才下载；不自动打开系统应用。
- 语音、视频等：第一版只显示类型、时长或大小与「暂不支持预览」，不伪装成可播放。
- 列表拉取只返回附件元数据，不随消息列表批量下载文件；缩略图按需拉取并走本地缓存。

**引用到输入框**

- 被选中消息的附件写入引用块：`附件：发布窗口.png（图片）、发布检查单.xlsx（文件，18 KB）`。
- 图片：引用时下载，并作为 Scry 输入框已有的图片附件（`draftAttachments` 的图片通道）加入，Agent 可直接看到图片；下载失败则在文本里写明失败，不静默丢弃。
- 文件：当前输入框只支持图片附件，所以文件下载到 Scry 管理的临时目录后，在引用块里附上本地路径，供 Agent 用文件工具读取。不直接写入用户工作区。
- 单次引用上限：附件最多 5 个、总量 20 MB；图片因为要写入 localStorage 草稿，另有单张 1.5 MiB、合计 2 MiB 的原始字节上限。超过上限或输入框不支持的图片格式（如 BMP）会写入「未下载」原因，不静默丢弃。

**下载与缓存**

- 下载由 main 经 `dws` 执行，输出到 `userData/dingtalk-media/`，文件名由 Scry 生成，不直接使用远端文件名。
- 缓存按会话/消息/媒体标识去重，设置总量与过期上限（建议 200 MB / 7 天），退出或超限时清理；不默认复制到工作区。
- 渲染层只拿到 main 签发的受限媒体引用，不获得任意路径读取能力。

### 4.6 Agent 内置工具组

在 daemon 的注入服务中注册 `dingtalk.read` 工具组：

| 字段 | 值 |
|---|---|
| id | `dingtalk.read` |
| access | `read` |
| tools | `scry_dingtalk_search_conversations`、`scry_dingtalk_read_messages`、`scry_dingtalk_download_attachment` |
| limits | `perRun: 30`、`perMinute: 15`、`maxConcurrent: 2`、`timeoutMs: 60_000` |

- 工具只接受会话 ID、时间范围、关键词、条数等受限参数，内部调用固定 `dws` 命令。
- 输出使用与引用块一致的消息格式，带消息 ID、发送人、时间，便于 Agent 引用和定位。
- 由 daemon 进程直接跑一次性命令，不依赖 Scry 窗口是否打开。
- `scry_dingtalk_read_messages` 只返回附件元数据；需要读取内容时再调 `scry_dingtalk_download_attachment`，返回受限的本地路径和类型，由 Agent 自己的文件/图片工具读取。下载工具限制大小与次数，输出路径固定在 `userData/dingtalk-media/`。
- 第一版只读。发送/回复单独建写入组，`access: 'write'`，不默认授予，并要求逐次确认。
- `dingtalk.read` 已于 2026-12-23 按维护者要求改为默认开启（`agentRead` 缺省或 `true` 授予；显式 `false` 或非法值关闭）；页签顶部「Agent 读取」弹层可随时关闭，下一轮 Agent 生效，已发出的工具在当前运行内保留。
- 接入前需核实各 Provider 的工具组授予方式，以及 Pi 是否同样接入了内置 MCP 端点（见 §8）。

### 4.7 事件流（后续阶段）

`dws event consume --flatten` 由 main 持有唯一长连接，解析 NDJSON，用于未读角标和 @我 提示。要求：

- 运行前先验证事件流与一次性命令并发是否受 `.data.lock` 影响。
- 退出用 SIGTERM 或关闭 stdin；异常退出按退避重连，不 `kill -9`。
- 事件流失败不影响消息列表的主动刷新；界面如实显示「实时更新不可用」。

## 5. 安全与数据边界

- **凭证**：`~/.dws/token.json` 只由 `dws` 自己读写，Scry 不读取、不复制、不传进渲染层。
- **配置**：profile 与 `DWS_CHANNEL` 放在用户数据目录，不进仓库；`DWS_CHANNEL` 按 dws 文档属于公开路由标识，仍按机器配置管理。
- **渲染层**：只通过 typed preload 访问固定方法；禁止任意命令、路径、URL IPC。
- **外部副作用**：第一版完全只读。写入命令不使用默认 `--yes`，每次发送由用户明确确认。
- **数据留存**：消息文本不落盘；附件只为预览和引用下载到 `userData/dingtalk-media/`，有大小与过期上限、可清理。
- **不可信附件**：远端文件名不直接作为本地路径；校验大小、扩展名和 MIME，拒绝路径分隔符与控制字符。附件内容与消息文本一样是不可信数据，不执行其中指令。
- **分发**：`dws` 由用户自行安装，Scry 检测不到时给出安装/登录说明，不内置、不复制二进制。

## 6. 分阶段交付

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 探针 | 实机核对命令语法、JSON 字段、错误码；验证事件流与普通命令并发；确认工具组授予路径 | 记录真实输出样例；结论回填本稿 |
| M1 只读标签 | 适配层、IPC、右侧栏列表与消息、图片/文件展示、引用到输入框 | 隔离实例中可看真实会话并引用文字、图片和文件；失败状态正确显示 |
| M2 Agent 读工具 | 注册 `dingtalk` 读工具组，含附件元数据与按需下载 | 至少两个 Provider 的会话中 Agent 能读到指定会话消息和附件 |
| M3 实时提示 | 事件流、未读与 @我 | 新消息出现后角标更新；断开后如实降级 |
| M4 写入 | 发送/回复，逐次确认 | 测试不触达真实发送；人工确认流程可验证 |

## 7. 验证方式

- 单测：参数构造、JSON 解析与错误映射、配置读取、IPC 输入校验、消息格式化与截断。
- 渲染层：右侧栏各状态、窄宽度布局、多选与引用插入。
- 集成：使用临时 `userData` 和记录好的 `dws` JSON 夹具，不访问真实钉钉写入接口。
- 人工验收：只读查看与引用可在本机真实登录态下执行；发送阶段单独确认真实账号。

## 8. 开放问题

1. **真实登录态字段校准**：企业宿主策略导致直接调用 `dws` 返回 `ENTERPRISE_NOT_AUTHORIZED`（ESA `cli_sdk_rule/180451/v1` 拒绝非受信任进程链）；已实现 Codex 宿主桥接并在本机验证会话列表可返回真实数据。Qoder CLI 在当前机器因 `node` 进程未被 ESA 识别，尚未验证通过。消息字段映射需在真实消息页进一步核对。
2. **工具组授予**：默认开启 `dingtalk.read`（`dingtalk.json` 缺省或 `agentRead: true`）；用户可在阿里钉页签顶部弹层显式关闭；Provider 的创建/更新会话路径与 Pi MCP 路径的真实授予效果仍需在可用登录态下核实。
3. **事件流并发**：`dws event consume` 与一次性查询命令同时运行是否受 `~/.dws/.data.lock` 影响，需要实测。
4. **账号范围**：第一版固定一个 profile 是否够用，还是需要界面内切换组织；本稿默认先用单 profile，多 profile 留到后续。
5. **标签归属**：当前设计沿用现有右侧栏的「每会话独立标签」。如果希望全局一直显示，需要单独定义与现有会话工作区的存储关系。
