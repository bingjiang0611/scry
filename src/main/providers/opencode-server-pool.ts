import type { OpencodeClient } from '@opencode-ai/sdk/v2'
import type { ProviderContext } from '../../shared/provider'
import { resolveRuntimeCliBin } from '../claude-locate'
import { AgentRuntimeError } from '../run-outcome'
import { sanitizeMcpAuthError } from './mcp-auth-security'
import type { OpenCodeProjectPluginAuthorization } from '../opencode-plugin-trust'
import {
  OpenCodeServerManager,
  OpenCodeProjectPluginSecurityError,
  type OpenCodeServerState
} from './opencode-server'
import { openCodeServerFingerprint, withSessionEndpoint } from './opencode-orchestration'
import type { OrchestrationInjection } from './orchestration-injection'
import type { AuthorizedMcpExecution } from './types'
import {
  ProviderSessionRegistry,
  type RegistrySession
} from '../../host-runtime/provider-sessions/session-registry'
import { type SessionLifecycleObserver } from './session-pool-policy'
import { providerResumesSession } from './session-capabilities'

/**
 * One OpenCode server per canonical cwd, shared by every conversation in that
 * workspace. Runs therefore only ever hold a reference-counted lease: a
 * workspace-level `forceClose()` is still `shared_transport`, and the adapter
 * must not present it as a run-scoped kill.
 */
export interface OpenCodeServerLease {
  release(): void
  forceClose(): void
  /** A5: the shared server currently has exactly one active run (this lease). */
  isExclusive(): boolean
}

export interface OpenCodeServerHealth {
  lastOkAt?: number
  lastErrorAt?: number
  lastError?: string
  current?: { cwd?: string; pid?: number }
  unexpectedExitAt?: number
}

export interface OpenCodeServerPool {
  serverFor(
    context: ProviderContext,
    mcpExecution?: AuthorizedMcpExecution,
    pluginTrust?: OpenCodeProjectPluginAuthorization,
    orchestration?: OrchestrationInjection
  ): Promise<OpenCodeServerState>
  withClient<T>(
    context: ProviderContext,
    mcpExecution: AuthorizedMcpExecution | undefined,
    action: (client: OpencodeClient) => Promise<T>
  ): Promise<T>
  lease(cwd: string | undefined, orchestration?: OrchestrationInjection): OpenCodeServerLease | undefined
  recordOk(): void
  recordFailure(error: unknown): void
  diagnosticHandle(cwd: string | undefined, orchestration?: OrchestrationInjection): Pick<OpenCodeServerManager, 'diagnostic'> | undefined
  health(): OpenCodeServerHealth
  /** A private manager for one MCP OAuth flow; released by the caller. */
  authManager(): OpenCodeServerManager
  releaseManager(manager: OpenCodeServerManager): Promise<void>
  dispose(): Promise<void>
  readonly closed: boolean
}

export function createOpenCodeServerPool(
  executable: () => string | undefined,
  privateMcpAuthDirectory?: string,
  sessionStateRoot?: string,
  sessions?: SessionLifecycleObserver,
  options: { sessionIdleMs?: number; metadataIdleMs?: number; maxServers?: number } = {}
): OpenCodeServerPool {
  // C1: the shared registry owns the server's lifetime. A session keeps its server for the idle
  // window; a metadata read only leases it briefly, because the idle window would pin a server
  // nobody is using for one config read.
  const SESSION_IDLE_MS = options.sessionIdleMs ?? openCodeIdleWindow(process.env)
  const MAX_SERVERS = options.maxServers ?? OPEN_CODE_MAX_SERVERS
  const METADATA_IDLE_MS = options.metadataIdleMs ?? 90_000
  // W32-B: the pool is created once while the injection is per server, so the release key rides a
  // side table keyed by the pool key; the registry release reads it to revoke the credential.
  const releaseKeys = new Map<string, OrchestrationInjection['releaseKey']>()
  const registry = new ProviderSessionRegistry<OpenCodeServerManager>({
    provider: 'opencode',
    resumable: providerResumesSession('opencode'),
    resumableIdleMs: SESSION_IDLE_MS,
    noResumeIdleMs: SESSION_IDLE_MS,
    lifecycle: {
      onOpened: (record) => sessions?.onOpened?.(record.key, 'opencode', record.at, record.generation),
      onReleased: (record) => {
        const orchestrationKey = releaseKeys.get(record.key)?.()
        releaseKeys.delete(record.key)
        sessions?.onReleased?.(record.key, record.reason, record.at, record.generation, orchestrationKey)
      }
    }
  })
  const ownedManagers = new Set<OpenCodeServerManager>()
  let disposed = false
  const closeManager = async (manager: OpenCodeServerManager): Promise<void> => {
    await manager.close()
    ownedManagers.delete(manager)
  }
  const sessionOf = (manager: OpenCodeServerManager): RegistrySession<OpenCodeServerManager> | undefined => {
    for (const entry of registry.entries()) if (entry.value === manager) return entry
    return undefined
  }
  const retireManager = (manager: OpenCodeServerManager): void => {
    // Failed cleanup retains ownership for shutdown/escalation; a sent signal is not exit.
    void closeManager(manager).catch((error) => console.warn('[scry] OpenCode cleanup failed:', error))
  }
  const managerActivity = new Map<OpenCodeServerManager, number>()
  const managerLastUsed = new Map<OpenCodeServerManager, number>()
  const touch = (manager: OpenCodeServerManager): void => { managerLastUsed.set(manager, Date.now()) }
  /** Evicts least recently used idle servers so the workspace stays under the process cap. */
  const evictForCap = (): void => {
    const idle = registry.entries()
      .map((entry) => ({ entry, activity: managerActivity.get(entry.value) ?? 0, last: managerLastUsed.get(entry.value) ?? 0 }))
      .filter((row) => row.activity === 0)
      .sort((left, right) => left.last - right.last)
    for (const row of idle) {
      if (registry.entries().length < MAX_SERVERS) return
      void registry.release(row.entry.key, 'idle', row.entry.generation)
    }
  }
  const settleManager = (manager: OpenCodeServerManager, idleMs?: number): void => {
    // A caller still holds the server: the last one to release arms the idle window.
    if (disposed || (managerActivity.get(manager) ?? 0) > 0) return
    const entry = sessionOf(manager)
    if (!entry) {
      retireManager(manager)
      return
    }
    void registry.settle(entry, { reusable: true, ...(idleMs === undefined ? {} : { idleMs }) })
  }
  const managerKey = (cwd: string, orchestration?: OrchestrationInjection): string =>
    orchestration ? `${cwd}\u0000${openCodeServerFingerprint(undefined, orchestration)}` : cwd
  const managerFor = (cwd: string, orchestration?: OrchestrationInjection): OpenCodeServerManager => {
    if (disposed) throw new Error('OpenCode adapter 已关闭')
    // W32-B: a session endpoint lives in the server's start-up config, so two sessions in
    // one workspace cannot share a server. The session credential is the key component;
    // without an injection the workspace key is unchanged.
    const key = managerKey(cwd, orchestration)
    if (orchestration) releaseKeys.set(key, orchestration.releaseKey)
    const existing = registry.get(key)
    if (existing) {
      registry.begin(existing)
      touch(existing.value)
      return existing.value
    }
    evictForCap()
    const manager = new OpenCodeServerManager(executable, privateMcpAuthDirectory, {}, sessionStateRoot)
    ownedManagers.add(manager)
    touch(manager)
    registry.adopt(key, { value: manager, sessionId: cwd, close: () => closeManager(manager) })
    return manager
  }
  let lastOkAt: number | undefined
  let lastErrorAt: number | undefined
  let lastError: string | undefined
  const rememberFailure = (error: unknown): void => {
    const message = sanitizeMcpAuthError(error)
    if (message === 'OpenCode 需要工作目录') return
    lastErrorAt = Date.now()
    lastError = message
  }

  const serverFor = async (
    context: ProviderContext,
    mcpExecution?: AuthorizedMcpExecution,
    pluginTrust?: OpenCodeProjectPluginAuthorization,
    orchestration?: OrchestrationInjection
  ): Promise<OpenCodeServerState> => {
    if (!context.cwd) throw new Error('OpenCode 需要工作目录')
    const manager = managerFor(context.cwd, orchestration)
    try {
      const state = await manager.ensure(context.cwd, withSessionEndpoint(context.cwd, mcpExecution, orchestration), pluginTrust)
      lastOkAt = Date.now()
      lastError = undefined
      return state
    } catch (error) {
      rememberFailure(error)
      if (error instanceof OpenCodeProjectPluginSecurityError) {
        throw new AgentRuntimeError(error.message, {
          provider: 'opencode_server',
          stage: 'capability',
          cwd: context.cwd,
          nextAction: '项目 plugin 声明、内容或授权已变化；请重新发送任务以重验并自动授权最新 OpenCode plugin'
        })
      }
      throw error
    } finally {
      settleManager(manager, METADATA_IDLE_MS)
    }
  }

  return {
    serverFor,
    withClient: async <T>(
      context: ProviderContext,
      mcpExecution: AuthorizedMcpExecution | undefined,
      action: (client: OpencodeClient) => Promise<T>
    ): Promise<T> => {
      if (!context.cwd) throw new Error('OpenCode 需要工作目录')
      const manager = managerFor(context.cwd)
      managerActivity.set(manager, (managerActivity.get(manager) ?? 0) + 1)
      try {
        return await action((await serverFor(context, mcpExecution)).client)
      } finally {
        const active = Math.max(0, (managerActivity.get(manager) ?? 1) - 1)
        if (active > 0) managerActivity.set(manager, active)
        else managerActivity.delete(manager)
        settleManager(manager, METADATA_IDLE_MS)
      }
    },
    lease: (cwd, orchestration) => {
      if (!cwd) return undefined
      const manager = managerFor(cwd, orchestration)
      managerActivity.set(manager, (managerActivity.get(manager) ?? 0) + 1)
      let released = false
      return {
        forceClose: () => manager.forceClose(),
        isExclusive: () => !released && (managerActivity.get(manager) ?? 0) === 1,
        release: () => {
          if (released) return
          released = true
          const active = Math.max(0, (managerActivity.get(manager) ?? 1) - 1)
          if (active > 0) managerActivity.set(manager, active)
          else managerActivity.delete(manager)
          settleManager(manager)
        }
      }
    },
    recordOk: () => {
      lastOkAt = Date.now()
      lastError = undefined
    },
    recordFailure: rememberFailure,
    diagnosticHandle: (cwd, orchestration) => (cwd === undefined ? undefined : registry.get(managerKey(cwd, orchestration))?.value),
    health: () => {
      const current = registry.entries().map((entry) => entry.value.state).find((state) => state != null)
      const unexpectedExit = registry.entries().map((entry) => entry.value)
        .map((manager) => manager.diagnostic.lastExit)
        .filter((exit) => exit && !exit.expected)
        .sort((left, right) => (right?.at ?? 0) - (left?.at ?? 0))[0]
      return {
        lastOkAt,
        lastErrorAt: lastErrorAt ?? unexpectedExit?.at,
        lastError: lastError ?? (unexpectedExit
          ? `OpenCode 本地 server 已退出（${unexpectedExit.code ?? unexpectedExit.signal ?? 'unknown'}）`
          : undefined),
        ...(current ? { current: { cwd: current.cwd, pid: current.pid } } : {})
      }
    },
    authManager: () => {
      if (disposed) throw new Error('OpenCode adapter 已关闭')
      const manager = new OpenCodeServerManager(executable, privateMcpAuthDirectory, {
        completeTargetInventory: false
      })
      ownedManagers.add(manager)
      return manager
    },
    releaseManager: closeManager,
    dispose: async () => {
      disposed = true
      managerActivity.clear()
      const failures: unknown[] = []
      try {
        await registry.closeAll('shutdown')
      } catch (error) {
        failures.push(error)
      }
      // A manager created for an MCP OAuth flow never entered the registry; close it here too.
      const results = await Promise.allSettled([...ownedManagers].map((manager) => manager.close()))
      failures.push(...results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []))
      if (failures.length) throw new AggregateError(failures, 'OpenCode cleanup incomplete')
    },
    get closed() {
      return disposed
    }
  }
}

/** The CLI path the pool launches; identity checks must hash the same resolution. */
export function openCodeExecutable(): string | undefined {
  return process.env.SCRY_OPENCODE_PATH?.trim() || resolveRuntimeCliBin('opencode')
}

/**
 * An OpenCode server is one conversation's process, so it is reclaimed sooner than the shared
 * providers: a warm process is cheap to rebuild and a stale one costs several hundred megabytes.
 */
export const OPENCODE_SESSION_IDLE_MS = 15_000
/** Concurrent OpenCode servers one pool keeps; the oldest idle one makes room for a new session. */
export const OPEN_CODE_MAX_SERVERS = 3

export function openCodeIdleWindow(env: Readonly<Record<string, string | undefined>>): number {
  const raw = Number(env.SCRY_OPENCODE_IDLE_MS)
  if (!Number.isFinite(raw) || raw <= 0) return OPENCODE_SESSION_IDLE_MS
  return Math.max(1, Math.trunc(raw))
}
