# P6 · 会话间消息（第二轮配套：Provider 通道、实测、三路分工）

配套 [P6-session-messaging](P6-session-messaging.md)。本文件只写三件事：五个 Provider 的通道与真实验证、三路并行分工与接口签名、合并顺序与各自验收。
证据目录：`~/.local/state/scry-handoff-evidence/W31/round2/`。所有实验在临时 `HOME`、临时工作区里跑，未读真实 `~/.scry`，未复制真实凭据。

## 1. Provider 通道与实测

| Provider | 版本 | 通道与档位 | 本轮命令 | 结果 | 证据 |
|---|---|---|---|---|---|
| Codex | codex-cli 0.170.0 | `thread/start` 线程级 `config`（一档：内存）；今天是进程级 `-c mcp_servers=` + env 头值，异常形状 header 与 stdio `env` 仍 inline 进 argv（B 路关掉）；一个 app-server 可承载多会话线程，所以进程级装不下会话级凭据 | `node experiments/w31-codex-thread-mcp2.mjs <dir>` | **通道成立**：`runtimeStatus: connected`、`authStatus: bearerToken`、工具被发现、探针 8 次带 Bearer、token 不在 argv/env。**两轮真机未跑**：`thread/resume` 返回 `no rollout found for thread id`（无登录态就没有 rollout） | `round2/codex-reuse/report.json` |
| Codex（服务端语义） | — | 会话级凭据注册表 | `node experiments/w31-session-credential.mjs <dir>` | **10 项断言全过**：同凭据第二轮仍通过、解析到第二轮 run、库里只有哈希、空闲过期、释放即撤销、重启清空、只作用于本会话 | `round2/session-credential/session-credential.json` |
| Qoder | qodercli 1.1.93 / SDK 1.0.17 | 当前 `--mcp-config` 0600 文件（二档）；以后 SDK 进程内（一档） | `qodercli --strict-mcp-config --mcp-config <file> -p "say hi"` | **只验证到 CLI 接受该参数**：没有「unknown option」，进程进入登录闸门后退出 1（`Not logged in`），探针 0 请求——MCP 初始化在登录之后。`qodercli mcp list` 不接受 `--mcp-config`，无第二个入口 | `round2/qoder/run.log`、`round2/qoder/mcp-list.log` |
| Pi | rotom（`rotom mcp --help`） | `--extension <path>` + 环境变量（二档：env） | 读 `pi-run.ts` + `rotom mcp --help` | **通道可承载会话级凭据**：扩展是 Scry 自己打包并校验哈希的（`pi-run.ts:56-66`），env 只在本用户进程内；且**有历史检索时 `mayReuse=false`**（`:67-69`），进程天然按会话，不会跨轮复用凭据 | `round2/pi-channel.txt` |
| OpenCode | 未安装 | `OPENCODE_CONFIG` 0600 文件（二档） | 仅代码核对（本机无 `opencode`） | **共享 server 装不下会话级凭据**：配置在 server 启动时写入、server 按 cwd 池化。方案与代价见主文档 §5.4：按会话起 server（推荐）、热重载（依赖未验证行为）、代理（不可行） | `round2/opencode-channel.txt` |
| Antigravity | agy 1.5.27 | ACP `session/new` 的 `mcpServers`（一档：内存） | `node experiments/w31-antigravity-acp.mjs <dir>` | **能力与报文形状已确认，端到端未跑**：`initialize` 报 `mcpCapabilities.http: true`；`session/new` 返回 `-32000 Authentication required`（临时 HOME 无登录）。请求报文形状已记录，token 已脱敏 | `round2/antigravity/antigravity-acp.json` |

### 1.1 结论

- 五条通道都在设计允许的档位内：Codex、Antigravity 一档；Qoder、Pi、OpenCode 二档（Qoder 以后可升一档）。
- 只有 Codex 的通道做过端到端协议验证（真的连上并列出工具）；其余四个受登录态限制，只到「通道被接受 / 能力位声明 / 代码接线」这一层。
- 端到端的共同阻塞点是同一件事：临时 HOME 无登录态，而规则禁止复制真实凭据。这不是实现阻塞，是实现期必须补的一次 L3 真机验证。

### 1.2 重跑方式

```bash
# Codex：线程级 MCP 注入 + token 暴露检查
node experiments/w31-codex-thread-mcp2.mjs ~/.local/state/scry-handoff-evidence/W31/round2/codex-reuse
# 会话级凭据语义（两轮模拟）
node experiments/w31-session-credential.mjs ~/.local/state/scry-handoff-evidence/W31/round2/session-credential
# Antigravity：ACP 报文形状（需已登录的临时 HOME 才能走到工具注册）
node experiments/w31-antigravity-acp.mjs ~/.local/state/scry-handoff-evidence/W31/round2/antigravity
```

## 2. 三路并行分工

| 路 | 负责 | 不负责 |
|---|---|---|
| A · 编排核心 | P1/P2、发送、打断、授权、上限、审计 | Provider 注入、工具 schema、界面 |
| B · 底座与注入 | 五个 Provider 的通道、底座服务、凭据注册表、历史检索迁移 | 工具语义、权限策略、界面 |
| C · 工具与界面 | `list`/`read`/`wait` 工具实现、A/B 两侧卡片、授权弹窗、一键停 | 通道、命令决策、上限数值 |

### 2.1 各路负责的文件

**A（编排核心）**

| 文件 | 改动 |
|---|---|
| `src/host-runtime/orchestration/orchestrator.ts` | 放开 agent actor（`:69`）、`stop_subtasks` 授权（`:238`） |
| `src/host-runtime/orchestration/orchestrator-commands.ts` | 新增 `session_message.grant` / `session_message.revoke` 命令与校验 |
| `src/host-runtime/orchestration/types.ts` | agent 身份字段（providerSessionKey、hop、grantId） |
| `src/host-runtime/orchestration/schema.ts` + `migrations.ts` | 授权表、hop/计数投影 |
| `src/host-runtime/orchestration/dispatch-mode.ts` | `auto` 解析层 |
| `src/host-runtime/orchestration/projection.ts`、`read-view.ts` | 授权与跳数投影 |
| `src/shared/session-messaging-limits.ts`（新） | 上限常量与计数键 |
| `src/shared/session-messaging.ts`（新） | 跨路共享类型（见 §3.1） |

**B（底座与注入）**

| 文件 | 改动 |
|---|---|
| `src/daemon/mcp/base-server.ts`（新） | 端点、认证、组过滤、超时、背压 |
| `src/daemon/mcp/session-credential-registry.ts`（新） | 哈希存储、解析、过期、撤销 |
| `src/daemon/mcp/tool-group.ts`（新） | 组注册接口（主文档 §9） |
| `src/main/providers/codex-mcp-config.ts`、`codex-run.ts`、`codex-protocol.ts` | 线程级 `config` 注入、去掉 argv/env 凭据 |
| `src/main/providers/orchestration-injection.ts`（新） | 注入契约（§3.5）：三档通道、`dispose` 幂等 |
| `src/main/providers/qoder-launch.ts`、`private-mcp-config.ts` | 0600 `--mcp-config` 会话级凭据与释放删除 |
| `src/main/providers/pi-run.ts` | `--extension` + env 通道对齐会话级凭据 |
| `src/main/providers/opencode-server.ts`、`opencode-server-pool.ts` | 按会话起 server（池键加 sessionKey） |
| `src/main/providers/antigravity-history-mcp.ts`、`antigravity.ts` | ACP 报文通道承载编排 MCP |
| `src/main/conversation-history-reader.ts` | 迁入底座，保留 `scry_thread_read` 与 `scry_history` 别名 |

**C（工具与界面）**

| 文件 | 改动 |
|---|---|
| `src/daemon/mcp/groups/session.ts`（新） | 五个工具 schema 与 handler |
| `src/daemon/mcp/groups/history.ts`（新） | 历史检索组 |
| `src/daemon/mcp/groups/capabilities.ts`（新） | `scry_capabilities` |
| `src/preload/index.ts`、`src/main/ipc*.ts` | 授权弹窗、一键停、卡片查询的 typed IPC |
| `src/renderer/components/…`（会话头、turn 徽标、出站卡片、授权弹窗） | 界面 |

### 2.2 热点文件（三路都会碰，必须按顺序）

`src/shared/session-messaging.ts`（A 拥有，B/C 只读）、`src/main/providers/codex-run.ts`、`src/main/providers/opencode-server.ts`、`src/host-runtime/orchestration/orchestrator.ts`、`src/preload/index.ts`。规则：热点文件同一时间只允许一路编辑；其它路先提接口或 TODO 注释以外的改动，冲突时后合的一方重跑本路验收。

### 2.3 合并顺序

| 顺序 | 内容 | 谁 | 可独立合并的理由 |
|---|---|---|---|
| 1 | 共享类型 + 组注册接口 + 上限常量（空实现） | A/C 共提 | 只加类型与常量，无行为 |
| 2 | P1/P2：agent actor 授权、`stop_subtasks` actor | A | 纯策略改动，有既有策略测试对照 |
| 3 | 底座 + 凭据注册表 + 历史检索迁移（别名） | B | 只搬历史检索，行为不变 |
| 4 | 会话组只读工具（`list`/`read`） | C | 只读，无写风险 |
| 5 | 发送/打断/授权/上限/审计 | A + C（C 做弹窗） | 写入单独一步 |
| 6 | 其余四个 Provider 的会话级注入（含 `orchestration-injection.ts`） | B | 逐 Provider 可单独回滚 |
| 7 | `wait` + A/B 卡片 + 一键停 | C | 依赖 5、6 的 runId 与事件 |

### 2.4 各路验收

**A**：agent 命令带齐 `providerSessionKey/runId/hop/grantId` 才被接受；超权限上限拒绝并留审计；`turn.author='agent'`、`origin='agent'` 在投影、trace、导出三处一致；上限计数按 `kind` 可观测；`run.stop` 与 `session.stop_subtasks` 对 agent 生效且只影响自己那条链；P1/P2 有既有策略测试 + 新用例。

**B**：五个 Provider 各自一条真机或代码证据说明凭据落点；`ps` 检查 argv 无凭据（Codex/Qoder/Pi 三个有进程的都要测）；凭据只在内存或 0600/env，会话释放后文件删除、注册表撤销；底座不可用时 run 照常完成；历史检索迁移前后同一 smoke 通过；新路径登记进 `scripts/performance-paths.json`。

**C**：五个工具从真实入口（preload → main → daemon 底座）可用；`read` 分页与 `maxCharsPerItem` 上限生效；`wait` 在订阅边沿返回、超时返回 `call_again`；B 侧徽标指向 A 的出站卡片；授权弹窗三选与撤销可用；一键停撤销凭据并清排队。

## 3. 三路之间的接口

### 3.1 共享类型（A 拥有）

```ts
// src/shared/session-messaging.ts
export type SessionMessageMode = 'auto' | 'immediate' | 'queue' | 'steer' | 'restart'
export type ToolGroupId = 'history.read' | 'session' | 'capabilities' | (string & {})

export interface AgentCallerIdentity {
  sessionKey: string            // 发起方 A
  providerSessionKey: string    // A 的 Provider 会话，凭据绑定的对象
  runId: string                 // 调用时解析出的当前 run
  hop: number
  grantId: string               // 授权依据
}

export interface SessionMessageRequest {
  targetSessionKey: string
  message: string
  mode?: SessionMessageMode
  clientRequestId: string       // 幂等键，必填
}

export type SessionMessageErrorCode =
  | 'session_not_found' | 'target_not_allowed' | 'target_workspace_mismatch'
  | 'permission_wider_than_caller' | 'cross_provider_permission_unsupported'
  | 'rate_limited' | 'hop_limit_exceeded'
  | 'queue_full' | 'duplicate_client_request_id' | 'orchestration_unavailable' | 'invalid_request'

export type SessionMessageResult =
  | { status: 'accepted'; runId: string; messageId: string
      delivery: 'started' | 'queued' | 'steered' | 'restarted'
      hop: number; grantId: string; seq: number; queuePosition?: number }
  | { status: 'rejected'; code: SessionMessageErrorCode; message: string; retryAfterMs?: number }
```

### 3.2 凭据注册表（B 拥有，A/C 消费）

```ts
// src/daemon/mcp/session-credential-registry.ts
export interface SessionCredentialScope {
  sessionKey: string
  providerSessionKey: string
  providerId: ProviderId
  groups: readonly ToolGroupId[]
}
export interface SessionCredentialRecord extends SessionCredentialScope {
  credentialHash: string       // sha256 hex；原文不存
  generation: number
  idleSince: number
}
export interface SessionCredentialRegistry {
  issue(scope: SessionCredentialScope): { credential: string; generation: number }
  resolve(credential: string): SessionCredentialRecord | undefined  // 命中即刷新 idleSince
  revokeProviderSession(providerSessionKey: string): number
  revokeSession(sessionKey: string): number
  revokeAll(): number
  sweep(now: number): number
}
export function createSessionCredentialRegistry(
  options?: { now?: () => number; idleTtlMs?: number }
): SessionCredentialRegistry
```

### 3.3 归属解析（A 拥有，底座调用）

```ts
export function resolveAgentCaller(input: {
  credential: string
  registry: SessionCredentialRegistry
  view: OrchestratorReadView
}):
  | { ok: true; caller: AgentCallerIdentity; groups: readonly ToolGroupId[] }
  | { ok: false; code: 'unknown_credential' | 'expired' | 'no_active_run' | 'run_terminal' }
```

### 3.4 组注册（B 定契约，C 实现组）

```ts
// src/daemon/mcp/tool-group.ts
export interface ToolGroupLimits { perRun: number; perMinute: number; maxConcurrent: number; timeoutMs: number }
export interface ToolCallContext {
  caller: AgentCallerIdentity
  group: ToolGroupId
  args: unknown
  seq: number
}
export interface ToolGroup {
  id: ToolGroupId
  schemaVersion: number
  access: 'read' | 'write'
  tools: readonly McpToolDefinition[]
  limits: ToolGroupLimits
  providers: Readonly<Partial<Record<ProviderId, 'available' | 'unavailable'>>>
  handle(call: ToolCallContext): Promise<ToolResult>
}
export function registerToolGroup(group: ToolGroup): void
export function toolGroupsFor(input: { granted: readonly ToolGroupId[]; providerId: ProviderId }): readonly ToolGroup[]
```

### 3.5 注入（B 拥有，按 Provider 分支）

```ts
// src/main/providers/orchestration-injection.ts（新）
export type InjectionTier = 'in-memory' | 'env' | 'private-file'
export interface OrchestrationInjection {
  tier: InjectionTier
  serverName: 'scry_mcp'
  url: string
  credential: string            // 只在内存里交给 Provider 一次
  dispose(): Promise<void>       // 删 0600 文件、撤销凭据，幂等
}
export function prepareOrchestrationInjection(input: {
  providerId: ProviderId
  providerSessionKey: string
  url: string
  credential: string
  launch: ProviderLaunchContext
}): Promise<OrchestrationInjection>
```

### 3.6 授权（A 拥有，C 只调用）

```ts
export interface SessionMessageGrant {
  grantId: string
  callerSessionKey: string
  targetSessionKey: string
  createdAt: number
  revokedAt?: number
}
export type GrantCommand =
  | { type: 'session_message.grant'; payload: { callerSessionKey: string; targetSessionKey: string } }
  | { type: 'session_message.revoke'; payload: { grantId: string } }
```

### 3.7 上限常量（A 拥有，三路共读）

```ts
// src/shared/session-messaging-limits.ts
export const SESSION_MESSAGING_LIMITS = {
  maxHop: 3,
  perPairPerMinute: 6,
  perCallerRun: 20,
  queuedPerTarget: 3,
  perWorkspacePerTenMinutes: 60
} as const
```

## 4. 排期（估算）

| 路 | 步骤 | 估算 |
|---|---|---|
| A | 接口 + P1/P2 | 3–4 人日 |
| A | 发送/打断/授权/上限/审计 | 4–6 人日 |
| B | 底座 + 注册表 + 历史迁移 | 3–4 人日 |
| B | Codex + Antigravity 会话级注入 | 3–4 人日 |
| B | Qoder/Pi/OpenCode 二档通道 | 3–5 人日 |
| C | 五个工具 | 3–4 人日 |
| C | 卡片/弹窗/一键停 | 3–4 人日 |

三路并行的关键路径是 B 的底座（顺序 3），A 的 P1/P2（顺序 2）与 C 的只读工具可以在它之前完成。合计约 8–11 个工作日（三路并行），单路串行约 22–31 人日。估算未用同类改动校准。

## 5. 未验证清单（交付时逐条保留）

1. Codex 两轮真机（同一线程第二轮仍能调用工具、服务端解析到第二轮 run）——需要登录态。
2. Antigravity 端到端工具调用——需要登录态。
3. Qoder 工具加载——登录卡在 MCP 初始化之前。
4. OpenCode 按会话起 server 的增量成本——本机无 CLI。
5. Pi 会话级凭据在真实会话复用下的行为（`mayReuse=false` 是代码结论，未跑真机）。
