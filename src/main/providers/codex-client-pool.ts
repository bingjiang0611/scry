import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { historyReaderEnvironment, type HistoryReaderConnection } from '../conversation-history-reader'
import type { OrchestrationInjection } from './orchestration-injection'
import { resolveRuntimeCliBin, runtimeCliEnv } from '../claude-locate'
import type { CodexHookTrustGrant } from '../codex-hook-trust'
import { CodexAppServerClient } from './codex-app-server'
import { createCodexIsolatedHome } from './codex-isolated-home'
import { sanitizeMcpAuthError } from './mcp-auth-security'
import { codexMcpConfig } from './codex-mcp-config'
import type { AuthorizedMcpExecution, ProviderRunRequest } from './types'
import { codexAccess, codexThreadParams, type CodexThreadResponse } from './codex-protocol'
import { verifyCodexTools } from './codex-served-tools'
import { ContinuationIdentityUnavailable, codexContinuationKey } from './continuation-identity'
import {
  ProviderSessionRegistry,
  type RegistrySession
} from '../../host-runtime/provider-sessions/session-registry'
import {
  SESSION_IDLE_RESUMABLE_MS,
  SESSION_IDLE_NO_RESUME_MS
} from '../../host-runtime/provider-sessions/session-registry'
import { idleWindowFor, type SessionLifecycleObserver } from './session-pool-policy'
import { providerResumesSession } from './session-capabilities'

/** C1 keeps one lifetime policy for every process-keeping Provider. */
export const CODEX_IDLE_DEFAULT_MS = providerResumesSession('codex')
  ? SESSION_IDLE_RESUMABLE_MS
  : SESSION_IDLE_NO_RESUME_MS

export function codexIdleWindowMs(env: Readonly<Record<string, string | undefined>>): number {
  return idleWindowFor('codex', env, 'SCRY_CODEX_IDLE_MS')
}

/** Released facts, not log lines: the host stores these as the session's lifecycle. */
export type CodexSessionObserver = SessionLifecycleObserver

/**
 * Codex app-server clients are expensive: one process owns threads, MCP servers and hook state.
 * The pool keeps one client per (cwd, hook trust, MCP, continuation identity, history reader) key and
 * leaves reuse and release to the shared session registry, so a Codex session is released for the
 * same reason as every other Provider's and never evicted to make room.
 */
export interface CodexClientPool {
  getClient: (
    cwd?: string,
    hookTrust?: CodexHookTrustGrant[],
    mcpExecution?: AuthorizedMcpExecution,
    expectedContinuationKey?: string,
    historyReader?: HistoryReaderConnection,
    orchestration?: OrchestrationInjection
  ) => CodexAppServerClient
  shutdownClient: (client: CodexAppServerClient) => Promise<void>
  scheduleClientShutdown: (client: CodexAppServerClient) => void
  request: <T>(
    method: string,
    params?: unknown,
    cwd?: string,
    hookTrust?: CodexHookTrustGrant[],
    mcpExecution?: AuthorizedMcpExecution,
    expectedContinuationKey?: string,
    historyReader?: HistoryReaderConnection,
    orchestration?: OrchestrationInjection
  ) => Promise<T>
  readonly clientActivity: Map<CodexAppServerClient, number>
  readonly clientActiveRuns: Map<CodexAppServerClient, number>
  /**
   * C1: the threads this client's live process already holds. A second turn on a live session starts
   * from the loaded thread instead of asking the Provider to resume it again; a process that died
   * starts empty, so the next turn resumes once.
   */
  hasLoadedThread: (client: CodexAppServerClient, threadId: string) => boolean
  noteLoadedThread: (client: CodexAppServerClient, threadId: string) => void
  /** Health is read, not inferred: the pool is the only writer of these fields. */
  health: () => {
    pid: number | undefined
    lastOkAt: number | undefined
    lastErrorAt: number | undefined
    lastError: string | undefined
    restarts: number
  }
  executable: () => string | undefined
  runtimeEnvironment: () => Record<string, string>
  sourceHomeFor: (env: Readonly<Record<string, string>>) => string
  ensureIsolatedHome: (sourceHome: string) => ReturnType<typeof createCodexIsolatedHome>
  /** The isolated home the pool materialised, if any; identity checks read the same value. */
  isolatedState: () => { home: ReturnType<typeof createCodexIsolatedHome> | undefined; sourceHome: string | undefined }
  /** C1: the thread this client carries, reported once the app-server names it. */
  requestOnOwnedThread: <T>(threadId: string, run: (client: CodexAppServerClient) => Promise<T>) => Promise<T | undefined>
  recordNativeSession: (client: CodexAppServerClient, threadId: string) => void
  closeAll: () => Promise<void>
}

export function createCodexClientPool(options: {
  isolatedHomePath?: string
  homeDir: string
  sessions?: CodexSessionObserver
  /** Tests pin the window; production reads it from the environment and the capability table. */
  idleWindowMs?: number
}): CodexClientPool {
  const { isolatedHomePath, homeDir, sessions } = options
  const CLIENT_IDLE_MS = options.idleWindowMs ?? codexIdleWindowMs(process.env)
  // W32-B: the pool is created once while the injection is per run, so the release key rides a
  // side table keyed by the pool key; the registry release reads it to revoke the credential.
  const releaseKeys = new Map<string, OrchestrationInjection['releaseKey']>()
  // C1: the registry owns reuse, idle release and the recorded reason; this pool owns the process.
  const registry = new ProviderSessionRegistry<CodexAppServerClient>({
    provider: 'codex',
    resumable: providerResumesSession('codex'),
    resumableIdleMs: CLIENT_IDLE_MS,
    noResumeIdleMs: CLIENT_IDLE_MS,
    lifecycle: {
      onOpened: (record) => sessions?.onOpened?.(record.key, 'codex', record.at, record.generation),
      onNativeSessionId: (record) => sessions?.onNativeSessionId?.(record.key, record.nativeSessionId, record.generation),
      onReleased: (record) => {
        const orchestrationKey = releaseKeys.get(record.key)?.()
        releaseKeys.delete(record.key)
        sessions?.onReleased?.(record.key, record.reason, record.at, record.generation, orchestrationKey)
      }
    }
  })
const clientActivity = new Map<CodexAppServerClient, number>()
/** A5：每个共享 client 上正在进行的 run 数；硬杀只回收计数为 1 的 client。 */
const clientActiveRuns = new Map<CodexAppServerClient, number>()
// Stdio MCP env files live as long as the pooled client that may (re)start the servers.
const clientFiles = new Map<CodexAppServerClient, () => void>()
const releaseClientFiles = (client: CodexAppServerClient): void => {
  const dispose = clientFiles.get(client)
  clientFiles.delete(client)
  dispose?.()
}
let lastClient: CodexAppServerClient | null = null
let lastOkAt: number | undefined
let lastErrorAt: number | undefined
let lastError: string | undefined
let restarts = 0
let isolatedHome: ReturnType<typeof createCodexIsolatedHome> | undefined
let isolatedSourceHome: string | undefined

const executable = (): string | undefined => process.env.SCRY_CODEX_PATH?.trim() || resolveRuntimeCliBin('codex')
const runtimeEnvironment = (): Record<string, string> => {
  const env = runtimeCliEnv(undefined, { providerId: 'codex' })
  // runtimeCliEnv may be a deliberately minimal test/launcher environment; keep the
  // adapter's configured home explicit so source-home derivation uses the same env key.
  return { ...env, HOME: env.HOME ?? homeDir }
}
const sourceHomeFor = (env: Readonly<Record<string, string>>): string => {
  const configured = process.env.SCRY_CODEX_SOURCE_HOME?.trim() || env.CODEX_HOME?.trim()
  if (configured) return configured
  if (env.HOME?.trim()) return join(env.HOME, '.codex')
  throw new ContinuationIdentityUnavailable('Codex runtime HOME 不可用')
}
const ensureIsolatedHome = (sourceHome: string): ReturnType<typeof createCodexIsolatedHome> => {
  if (isolatedHome) {
    if (isolatedSourceHome !== sourceHome) {
      throw new ContinuationIdentityUnavailable('Codex source home 已变化；请重启 Provider 后再继续')
    }
    return isolatedHome
  }
  isolatedHome = createCodexIsolatedHome(sourceHome, isolatedHomePath)
  isolatedSourceHome = sourceHome
  return isolatedHome
}
/** One set per client object: a restart is a new generation, so the pool drops the old threads. */
const loadedThreads = new WeakMap<CodexAppServerClient, Set<string>>()
const forgetLoadedThreads = (client: CodexAppServerClient): void => { loadedThreads.delete(client) }
const noteLoadedThread = (client: CodexAppServerClient, threadId: string): void => {
  if (!threadId) return
  const threads = loadedThreads.get(client) ?? new Set<string>()
  threads.add(threadId)
  loadedThreads.set(client, threads)
}
const hasLoadedThread = (client: CodexAppServerClient, threadId: string): boolean =>
  loadedThreads.get(client)?.has(threadId) === true
/** A thread this process has not seen yet may still be loaded: the app-server is the only other witness. */
const threadIsLoaded = async (client: CodexAppServerClient, threadId: string): Promise<boolean> => {
  try {
    const read = await client.request<{ thread?: { status?: unknown } }>('thread/read', { threadId, includeTurns: false })
    const status = read.thread?.status
    return typeof status === 'object' && status !== null && (status as { type?: unknown }).type !== 'notLoaded'
  } catch { return false }
}
const sessionOf = (client: CodexAppServerClient): RegistrySession<CodexAppServerClient> | undefined => {
  for (const entry of registry.entries()) if (entry.value === client) return entry
  return undefined
}
/** Ends the pooled process itself. The registry calls this through the session's `close`. */
const closeClient = async (client: CodexAppServerClient): Promise<void> => {
  clientActivity.delete(client)
  clientActiveRuns.delete(client)
  if (lastClient === client) lastClient = null
  try {
    await client.shutdown()
  } finally {
    releaseClientFiles(client)
  }
}
/** A turn ended: the session is reusable, so the registry owns when it goes away. */
const scheduleClientShutdown = (client: CodexAppServerClient): void => {
  // An active run still owns this process; arming the idle clock now would close it mid-turn.
  if ((clientActivity.get(client) ?? 0) > 0 || (clientActiveRuns.get(client) ?? 0) > 0) return
  const entry = sessionOf(client)
  if (!entry) return
  void registry.settle(entry, { reusable: true })
}
const endClientActivity = (client: CodexAppServerClient): void => {
  const active = Math.max(0, (clientActivity.get(client) ?? 1) - 1)
  if (active > 0) clientActivity.set(client, active)
  else clientActivity.delete(client)
  scheduleClientShutdown(client)
}
/** An explicit close (failure, shutdown) leaves the registry so no reuse can hand out the corpse. */
const shutdownClient = async (client: CodexAppServerClient): Promise<void> => {
  const entry = sessionOf(client)
  if (!entry) {
    await closeClient(client)
    return
  }
  await registry.release(entry.key, 'error', entry.generation)
}
const getClient = (
  cwd?: string,
  hookTrust: CodexHookTrustGrant[] = [],
  mcpExecution?: AuthorizedMcpExecution,
  expectedContinuationKey?: string,
  historyReader?: HistoryReaderConnection,
  orchestration?: OrchestrationInjection
): CodexAppServerClient => {
  const trustedHooks = [...hookTrust].sort((left, right) => left.key.localeCompare(right.key))
  const trustKey = trustedHooks.map((hook) => `${hook.key}\0${hook.currentHash}`).join('\n')
  const env = runtimeEnvironment()
  const sourceHome = sourceHomeFor(env)
  const privateHome = ensureIsolatedHome(sourceHome)
  let identity = ''
  if (expectedContinuationKey) {
    identity = codexContinuationKey(
      { providerId: 'codex', ...(cwd ? { cwd } : {}) },
      sourceHome,
      privateHome.path,
      executable(),
      env,
      'materialized'
    )
    if (identity !== expectedContinuationKey) {
      throw new ContinuationIdentityUnavailable('Codex 接续身份已变化，请重新预览')
    }
  }
  // W32-B: the orchestration credential belongs to the Provider session, so it is the key's
  // session component; a per-run reader would open a new app-server every turn and is only the
  // legacy fallback for a run without a session injection.
  const sessionKey = orchestration
    ? createHash('sha256').update(orchestration.credential).digest('hex')
    : historyReader ? createHash('sha256').update(JSON.stringify(historyReader)).digest('hex') : 'none'
  const key = `${cwd ?? ''}\0${trustKey}\0${mcpExecution?.fingerprint ?? 'none'}\0${identity}\0${sessionKey}`
  if (orchestration) releaseKeys.set(key, orchestration.releaseKey)
  const existing = registry.get(key)
  if (existing) {
    registry.begin(existing)
    lastClient = existing.value
    return existing.value
  }
  const path = executable()
  if (!path) throw new Error('Codex CLI 未找到')
  if (lastErrorAt) restarts++
  delete env.SCRY_CODEX_SOURCE_HOME
  const appServerArgs = [
    'app-server',
    '--strict-config',
    '--disable', 'apps',
    '--disable', 'plugins',
    '--disable', 'remote_plugin',
    '--disable', 'external_migration',
    '--disable', 'skill_mcp_dependency_install'
  ]
  // Trusted project configs may define optional profiles without a default; app-server strict mode still requires one.
  const projectTrustArgs = cwd
    ? [
        '-c', `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
        '-c', 'default_permissions=":workspace"'
      ]
    : []
  const hookTrustArgs = trustedHooks.length > 0
    ? ['-c', `hooks={state={${trustedHooks.map((hook) =>
        `${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}`
      ).join(',')}}}`]
    : []
  // The endpoint's history group cannot serve a frozen snapshot yet, so the per-run reader stays
  // registered as well; dropping it here would take away the only path that can answer today.
  // The session endpoint itself travels in the thread config (`thread/start` / `thread/resume`),
  // so neither argv nor env carries its credential.
  const mcp = codexMcpConfig(mcpExecution, historyReader)
  if (mcp.skipped?.length) {
    // A skipped server must still be visible to whoever reads the log: a tool silently
    // disappearing is worse than a named reason.
    console.warn('[scry] MCP servers left out of this run:',
      mcp.skipped.map((item) => `${item.name} (${item.reason})`).join('; '))
  }
  const args = [
    ...projectTrustArgs,
    ...hookTrustArgs,
    ...mcp.args,
    ...appServerArgs
  ]
  let client: CodexAppServerClient
  try {
    client = new CodexAppServerClient({
      command: path,
      args,
      cwd,
      env: {
        ...(historyReader ? historyReaderEnvironment(env) : env),
        CODEX_HOME: privateHome.path,
        // The reader is registered on argv with this variable, so the token has to accompany it
        // whether or not a session endpoint exists; a session run keeps the legacy reader too.
        ...(historyReader ? { SCRY_HISTORY_READER_TOKEN: historyReader.token } : {}),
        ...mcp.env
      }
    })
  } catch (error) {
    mcp.dispose?.()
    throw error
  }
  if (mcp.dispose) clientFiles.set(client, mcp.dispose)
  registry.adopt(key, { value: client, sessionId: '', close: () => closeClient(client) })
  lastClient = client
  return client
}

const request = async <T>(
  method: string,
  params?: unknown,
  cwd?: string,
  hookTrust: CodexHookTrustGrant[] = [],
  mcpExecution?: AuthorizedMcpExecution,
  expectedContinuationKey?: string,
  historyReader?: HistoryReaderConnection,
  orchestration?: OrchestrationInjection
): Promise<T> => {
  const client = getClient(cwd, hookTrust, mcpExecution, expectedContinuationKey, historyReader, orchestration)
  clientActivity.set(client, (clientActivity.get(client) ?? 0) + 1)
  try {
    const result = await client.request<T>(method, params)
    lastOkAt = Date.now()
    lastError = undefined
    return result
  } catch (error) {
    lastErrorAt = Date.now()
    lastError = sanitizeMcpAuthError(error)
    // The process generation failed under this request, so no thread is loaded in it any more.
    forgetLoadedThreads(client)
    throw error
  } finally {
    endClientActivity(client)
  }
}

  return {
    getClient,
    shutdownClient,
    scheduleClientShutdown,
    request,
    clientActivity,
    clientActiveRuns,
    hasLoadedThread,
    noteLoadedThread,
    health: () => ({ pid: lastClient?.pid, lastOkAt, lastErrorAt, lastError, restarts }),
    executable,
    runtimeEnvironment,
    sourceHomeFor,
    ensureIsolatedHome,
    isolatedState: () => ({ home: isolatedHome, sourceHome: isolatedSourceHome }),
    /**
   * G6: one request against whichever pooled session already holds this thread. Codex refuses
   * `thread/resume` for a thread another client of the same app-server wrote ("already has an active
   * writer"), and 倒回对话 has to reach the process that owns the conversation instead of starting a
   * second writer for it. Undefined means no pooled client holds it, so the caller opens one.
   */
  requestOnOwnedThread: async <T>(
    threadId: string,
    run: (client: CodexAppServerClient) => Promise<T>
  ): Promise<T | undefined> => {
    for (const entry of registry.entries()) {
      if (!hasLoadedThread(entry.value, threadId) && !(await threadIsLoaded(entry.value, threadId))) continue
      // The revert is work on this session, so the registry must treat the process as busy until it
      // ends: an idle release in the middle would shut down the app-server the thread lives in.
      clientActivity.set(entry.value, (clientActivity.get(entry.value) ?? 0) + 1)
      registry.begin(entry)
      try { return await run(entry.value) } finally {
        // Settling (when no run is left) restarts the idle clock from the moment the rewind finished.
        endClientActivity(entry.value)
      }
    }
    return undefined
  },
  recordNativeSession: (client, threadId) => {
    const entry = sessionOf(client)
    if (entry) registry.noteNativeSessionId(entry, threadId)
  },
  closeAll: () => registry.closeAll('shutdown')
  }
}

/**
 * C1/W32-B: one place opens a thread, so the pool's loaded-thread bookkeeping and the run's
 * external session id cannot drift apart.
 */
export async function openCodexThread(input: {
  appServer: CodexAppServerClient
  runRequest: ProviderRunRequest
  request: (method: string, params?: unknown) => Promise<CodexThreadResponse>
  onNativeThread?: (client: CodexAppServerClient, threadId: string) => void
  history: { verifySession: (threadId: string) => void }
  hasLoadedThread: (client: CodexAppServerClient, threadId: string) => boolean
  noteLoadedThread: (client: CodexAppServerClient, threadId: string) => void
}): Promise<{ externalSessionId: string; thread?: CodexThreadResponse }> {
  const { appServer, runRequest } = input
  // A live session already holds this thread, so the second turn starts on it instead of asking
  // the Provider to resume it again. A restarted app-server starts empty and resumes once.
  const loadedHere = runRequest.resume !== undefined && input.hasLoadedThread(appServer, runRequest.resume)
  const attach = codexThreadParams({
    ...(runRequest.resume ? { resume: runRequest.resume } : {}),
    cwd: runRequest.cwd,
    ...(runRequest.model ? { modelId: runRequest.model.id } : {}),
    access: codexAccess(runRequest.permissionMode),
    ...(runRequest.orchestration ? { threadConfig: { mcp_servers: runRequest.orchestration.serverConfig() } } : {})
  })
  const thread = loadedHere ? undefined : await input.request(attach.method, attach.params)
  const externalSessionId = thread ? thread.thread.id : runRequest.resume!
  input.noteLoadedThread(appServer, externalSessionId)
  input.onNativeThread?.(appServer, externalSessionId)
  input.history.verifySession(externalSessionId)
  if (runRequest.orchestration || runRequest.historyReader) {
    await verifyCodexTools(appServer, externalSessionId, Boolean(runRequest.orchestration))
  }
  return { externalSessionId, thread }
}
