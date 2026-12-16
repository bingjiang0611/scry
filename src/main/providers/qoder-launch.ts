import { realpathSync } from 'node:fs'
import { qodercliAuth, type SDKUserMessage, type StartDaemonOptions } from '@qoder-ai/qoder-agent-sdk'
import type { AgentPermissionMode } from '../../shared/runtime'
import { maskSecrets } from '../../shared/trace'
import { resolveRuntimeCliBin, runtimeCliEnv } from '../claude-locate'
import { authorizedMcpServers } from '../mcp-config'
import { writePrivateMcpConfig, type PrivateMcpConfig } from './private-mcp-config'
import type { AuthorizedMcpExecution } from './types'
import type { OrchestrationInjection } from './orchestration-injection'

export function heldPrompt(): { stream: AsyncIterable<never>; release: () => void } {
  let release = (): void => {}
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    stream: (async function* (): AsyncIterable<never> {
      await wait
    })(),
    release
  }
}

export function livePrompt(
  text: string,
  userMessageUuid: string,
  onPull?: () => void
): { stream: AsyncIterable<SDKUserMessage>; release: () => void } {
  let release = (): void => {}
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    stream: (async function* (): AsyncIterable<SDKUserMessage> {
      // The SDK pulls the message after its own handshake; callers time this as the sent boundary.
      onPull?.()
      yield {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
        uuid: userMessageUuid
      } as SDKUserMessage
      await wait
    })(),
    release
  }
}

const STDERR_KEPT_CHARS = 8_192
const STDERR_REPORTED_CHARS = 4_096

/**
 * Keep the SDK daemon's stderr as bounded, masked diagnostics for a failed turn.
 */
export class QoderStderrTail {
  #text = ''
  #truncated = false

  push(chunk: string): void {
    this.#text += chunk
    if (this.#text.length <= STDERR_KEPT_CHARS) return
    this.#text = this.#text.slice(-STDERR_KEPT_CHARS)
    this.#truncated = true
  }

  attach(error: unknown): unknown {
    // A cut buffer starts mid-line, possibly mid-secret: drop that line before masking.
    const kept = this.#truncated ? this.#text.slice(this.#text.indexOf('\n') + 1) : this.#text
    const tail = (maskSecrets(kept.trim()) ?? '').slice(-STDERR_REPORTED_CHARS)
    if (!tail || !(error instanceof Error) || error.message.includes(tail)) return error
    error.message = `${error.message}\nQoder CLI stderr (last ${tail.length} chars, secrets masked):\n${tail}`
    return error
  }
}

export function resolveQoderSdkExecutable(executable: string): string {
  try {
    return realpathSync(executable)
  } catch {
    return executable
  }
}

export interface QoderMcpLaunch {
  options: { mcpServers: Record<string, unknown>; extraArgs?: PrivateMcpConfig['extraArgs'] }
  dispose(): void
}

/**
 * The authorized MCP servers for one Qoder launch, kept off the CLI argv. The SDK
 * would serialize them into `--mcp-config <json>`; qodercli reads a value that does
 * not start with `{` as a file path (`resolveMcpConfigEntry`, 1.1.11 and 1.1.92), so
 * they go to a private file instead.
 *
 * W32-B closed the last inline route. The SDK's `buildCliMcpServers` passes a config
 * through unchanged unless it has `tools`, which it rewrites into `toolOverrides` plus
 * `--settings` permission rules. Scry cannot reproduce that rewrite exactly, and the
 * only remaining way to keep it was the inline argv form, where the same config's
 * headers land on a command line every local user can read. Such a launch is now
 * refused with the server named, instead of leaking or silently changing which tools
 * load.
 */
export function qoderMcpLaunch(execution?: AuthorizedMcpExecution, orchestration?: OrchestrationInjection): QoderMcpLaunch {
  const servers = {
    ...authorizedMcpServers(execution),
    ...(orchestration ? (orchestration.configFragment().mcp as Record<string, Record<string, unknown>>) : {})
  }
  const withTools = Object.entries(servers).find(([, config]) => Object.hasOwn(config, 'tools'))
  if (withTools) {
    throw new Error(`MCP 服务 ${withTools[0]} 的 tools 配置需要 SDK 重写工具覆盖与权限规则，Scry 不能如实放进命令行；请移除 tools 后重试`)
  }
  const file = writePrivateMcpConfig(servers)
  return file
    ? { options: { mcpServers: {}, extraArgs: file.extraArgs }, dispose: file.dispose }
    : { options: { mcpServers: {} }, dispose: () => {} }
}

/**
 * Qoder SDK mode disables the cross-agent compatibility directory by default. Enable discovery only;
 * Qoder's native folder trust still gates project skills.
 *
 * A2: an accepted "本次会话允许" rule rides the same allow list Claude uses, so a recreated process
 * starts with the rules the user already granted instead of asking again.
 */
export function qoderSettings(sessionAllowRules: readonly string[] = []): Record<string, unknown> {
  return {
    skills: { loadFromAgentsDirectory: true },
    ...(sessionAllowRules.length > 0 ? { permissions: { allow: [...sessionAllowRules] } } : {})
  }
}

/** The exact CLI entry the SDK launches; identity checks must hash this same path. */
export function qoderExecutable(): string | undefined {
  const detected = process.env.SCRY_QODERCLI_PATH?.trim() || resolveRuntimeCliBin('qoder')
  return detected ? resolveQoderSdkExecutable(detected) : undefined
}

/**
 * Everything the daemon owns: credentials, the CLI entry and the environment it is spawned with.
 * A daemon-bound Query must not carry these again (the SDK rejects them).
 */
export function qoderDaemonOptions(stderrTail?: QoderStderrTail): StartDaemonOptions {
  const executable = qoderExecutable()
  if (!executable) throw new Error('Qoder CLI 未找到')
  return {
    auth: qodercliAuth(),
    pathToQoderCLIExecutable: executable,
    env: {
      ...runtimeCliEnv(undefined, { providerId: 'qoder' }),
      // Waiting is visible in Scry, with explicit user-controlled cancellation.
      // Silence must not trigger the CLI's destructive background wait ceiling.
      QODERCLI_PRINT_BG_WAIT_CEILING_MS: '0'
    },
    ...(stderrTail ? { stderr: (data: string) => stderrTail.push(data) } : {}),
    initializeTimeoutMs: 30_000
  }
}

/** Session-scoped options. Launch options (auth/env/CLI path) belong to `qoderDaemonOptions`. */
export function qoderOptions(
  cwd: string | undefined,
  resume?: string,
  permissionMode: AgentPermissionMode = 'default',
  mcp: QoderMcpLaunch['options'] = { mcpServers: {} },
  /** A2: rules the user accepted for this session earlier; re-sent with the launch. */
  sessionAllowRules: readonly string[] = []
): Record<string, unknown> {
  const permissions = permissionMode === 'full_access'
    ? { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }
    : {
        permissionMode: permissionMode === 'auto_review'
          ? 'auto'
          : permissionMode === 'auto_accept_edits' ? 'acceptEdits' : 'default'
      }
  return {
    cwd,
    resume,
    ...permissions,
    includePartialMessages: true,
    includeHookEvents: true,
    settingSources: ['user', 'project', 'local'],
    settings: qoderSettings(sessionAllowRules),
    // Qoder must never discover MCP implicitly. Scry injects only the exact
    // fingerprinted configs that passed Scry's Guard and execution checks.
    strictMcpConfig: true,
    ...mcp,
    controlRequestTimeoutMs: 30_000
  }
}
