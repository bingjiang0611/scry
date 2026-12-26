import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type { ProviderContext } from '../../shared/provider'
import type { BackgroundWork } from '../../shared/background-work'
import type { TraceEvent } from '../../shared/trace'
import { createPiRpcDecoder } from './pi-rpc-decoder'
import { PI_RPC_COMMAND_TIMEOUT_MS, PI_RPC_MAX_FRAME_BYTES } from './pi-runtime'
import {
  ProviderSessionRegistry,
  type ProviderBackgroundLostRecord,
  type ProviderSessionReleaseReason,
  type RegistrySession
} from '../../host-runtime/provider-sessions/session-registry'
import { piIdleWindowMs } from './session-pool-policy'
import { providerResumesSession } from './session-capabilities'
import { type JsonRecord } from './pi-shared'
import { PiSessionObserver, type PiSessionBindings } from './pi-session-observer'
import type { PiAgentProfile } from '../pi-agent-profiles'
import { PerformanceTrace } from '../performance-timing'
import { captureProcessIdentity } from '../process-diagnostics'
import { signalSpawnedChild } from '../claude-spawned-child'

let eventCounter = 0
export const piEventSequence = (): number => eventCounter++
export const piEvent = (runId: string, fields: Omit<TraceEvent, 'id' | 'runId' | 'ts'>): TraceEvent => ({
  id: `pi-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`,
  runId,
  ts: new Date().toISOString(),
  ...fields
})

export class PiRpcProcess {
  private readonly pending = new Map<string, {
    resolve: (response: JsonRecord) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout> | undefined
    command: string
  }>()
  private readonly listeners = new Set<(event: JsonRecord) => void>()
  private readonly sessionListeners = new Set<(event: JsonRecord, foreground: boolean) => boolean>()
  private sessionMonitorCleanup: (() => void) | undefined
  private readonly failureListeners = new Set<(error: Error) => void>()
  private stderr = ''
  private requestSeq = 0
  private failed: Error | null = null
  private closing = false
  private processExited = false
  private closed = false
  private catalogResponses = 0
  private foregroundTurns = 0
  private foregroundCycle = false
  private catalogTrace?: PerformanceTrace
  private readonly identity: ReturnType<typeof captureProcessIdentity>
  private readonly closeEvent: Promise<void>
  /** One observation of this process; it survives turns and dies with the child. */
  readonly observer: PiSessionObserver

  private constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly profile: PiAgentProfile,
    private readonly maxFrameBytes = PI_RPC_MAX_FRAME_BYTES,
    catalogTrace?: PerformanceTrace,
    readonly providerId: 'pi' | 'rotom' = 'pi'
  ) {
    this.catalogTrace = catalogTrace
    this.observer = new PiSessionObserver({ providerId })
    child.once('exit', () => { this.processExited = true })
    this.identity = process.platform === 'win32' ? Promise.resolve(undefined) : captureProcessIdentity(child.pid)
    if (catalogTrace) child.once('spawn', () => catalogTrace.mark('spawned'))
    this.closeEvent = new Promise((resolve) => child.once('close', () => {
      this.closed = true
      this.catalogTrace?.mark('closed')
      resolve()
    }))
    child.stdin.on('error', (error) => this.fail(error))
    const decoder = createPiRpcDecoder(this.maxFrameBytes)
    child.stdout.pipe(decoder)
    decoder.on('data', (message: JsonRecord) => this.receive(message))
    decoder.on('error', (error: Error) => {
      this.fail(new PiRpcTransportError('process', `Pi RPC stdout JSONL 解码失败：${error.message}`, { cause: error }))
      this.terminate()
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { this.stderr = `${this.stderr}${chunk}`.slice(-16_384) })
    child.on('error', (error) => this.fail(new PiRpcTransportError('process', `Pi RPC 进程错误：${error.message}`, { cause: error })))
    child.on('close', (code, signal) => {
      if (!this.closing && !this.failed) {
        this.fail(new PiRpcTransportError('process', `Pi RPC 进程提前退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）：${this.stderr.trim()}`))
      }
    })
  }

  static start(profile: PiAgentProfile, args: string[], env: Record<string, string>, cwd?: string, maxFrameBytes = PI_RPC_MAX_FRAME_BYTES, catalogTrace?: PerformanceTrace, spawnEnv?: Record<string, string>, providerId: 'pi' | 'rotom' = 'pi'): PiRpcProcess {
    const child = spawn(profile.executable, args, {
      cwd: cwd || homedir(),
      env: spawnEnv ? { ...env, ...spawnEnv } : env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    return new PiRpcProcess(child, profile, maxFrameBytes, catalogTrace, providerId)
  }

  private receive(message: JsonRecord): void {
    if (this.failed) return
    if (message.type === 'response' && typeof message.id === 'string') {
      const pending = this.pending.get(message.id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        // Catalog timing sees only lifecycle/counts, never RPC data, command names or errors.
        if (this.catalogTrace) {
          this.catalogResponses++
          if (this.catalogResponses === 1) this.catalogTrace.mark('first_response')
          if (this.pending.size === 0) this.catalogTrace.mark('responses_received', { rpcResponses: this.catalogResponses })
        }
        if (message.success === false) {
          pending.reject(new PiRpcCommandError(pending.command, String(message.error ?? 'Pi RPC command failed')))
        } else pending.resolve(message)
        return
      }
    }
    // Private control frames are consumed before the native recorder and the user log.
    const starting = message.type === 'agent_start'
    const foreground = starting
      ? this.foregroundTurns > 0 && !this.observer.nativeTurnActive
      : this.foregroundCycle
    if (starting && foreground) this.foregroundCycle = true
    const verdict = this.observer.observe(message, foreground)
    // The foreground turn ends at settle, before pi-run finishes async finalization and detaches
    // its listener. A nil-cycle native settle must not consume a newer waiting host run.
    if (foreground && message.type === 'agent_settled') {
      this.foregroundCycle = false
      this.foregroundTurns = Math.max(0, this.foregroundTurns - 1)
    }
    if (verdict === 'private') return
    for (const listener of this.sessionListeners) {
      if (listener(message, foreground)) return
    }
    for (const listener of this.listeners) listener(message)
  }

  /** Attach the turn's trace and session sinks; a reused process replaces them, not its state. */
  bindObserver(bindings: PiSessionBindings): void {
    this.observer.bind(bindings)
  }

  beginForegroundTurn(): void {
    this.foregroundTurns += 1
  }

  endForegroundTurn(): void {
    this.foregroundTurns = Math.max(0, this.foregroundTurns - 1)
    if (this.foregroundTurns === 0) this.foregroundCycle = false
  }

  private fail(error: Error): void {
    if (this.failed) return
    this.failed = error
    this.sessionMonitorCleanup?.()
    this.sessionMonitorCleanup = undefined
    this.observer.dispose()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const listener of this.failureListeners) listener(error)
  }

  onEvent(listener: (event: JsonRecord) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Install exactly one monitor for this child process; it dies with the process. */
  installSessionMonitor(install: () => () => void): void {
    if (this.sessionMonitorCleanup) return
    this.sessionMonitorCleanup = install()
  }

  /** One persistent session router; consumed events never leak to a foreground run. */
  onSessionEvent(listener: (event: JsonRecord, foreground: boolean) => boolean): () => void {
    this.sessionListeners.add(listener)
    return () => this.sessionListeners.delete(listener)
  }

  onFailure(listener: (error: Error) => void): () => void {
    if (this.failed) listener(this.failed)
    else this.failureListeners.add(listener)
    return () => this.failureListeners.delete(listener)
  }

  send(command: JsonRecord, timeoutMs: number | null = PI_RPC_COMMAND_TIMEOUT_MS): Promise<JsonRecord> {
    if (this.failed) return Promise.reject(this.failed)
    if (this.closing || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return Promise.reject(new Error('Pi RPC stdin 已关闭'))
    }
    const id = `scry-${++this.requestSeq}`
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id)
        reject(new PiRpcTransportError('timeout', `Pi RPC ${String(command.type ?? 'command')} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, command: String(command.type ?? 'command') })
      this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`, (error) => {
        if (!error) return
        const pending = this.pending.get(id)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pending.delete(id)
        reject(new PiRpcTransportError('write', `Pi RPC stdin 写入失败：${error.message}`, { cause: error }))
      })
    })
  }

  notify(message: JsonRecord): void {
    if (this.failed || this.closing || this.child.stdin.destroyed || this.child.stdin.writableEnded) return
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private async waitForClose(): Promise<boolean> {
    if (this.closed) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.closeEvent,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 750) })
      ])
      return this.closed
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.fail(new Error('Pi RPC 已关闭'))
    if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) this.child.stdin.end()
    if (await this.waitForClose()) return
    this.terminate()
    if (await this.waitForClose()) return
    // The main stop lifecycle cancels its escalation when this run settles. Keep ownership until
    // the child really closes, including launchers that ignore abort, stdin EOF and SIGTERM.
    this.forceTerminate()
    if (!await this.waitForClose()) throw new Error('Pi RPC SIGKILL 后仍未确认进程关闭')
  }

  terminate(): void {
    this.closing = true
    this.signal('SIGTERM')
  }

  abort(): void {
    this.fail(new Error('Pi RPC 已被用户中止'))
    this.terminate()
  }

  forceTerminate(): void {
    this.fail(new Error('Pi RPC 已被强制终止'))
    this.closing = true
    this.signal('SIGKILL')
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.processExited || this.closed || this.child.exitCode !== null || this.child.signalCode !== null) return
    signalSpawnedChild(this.child, this.identity, signal)
  }

  // A reused process attributes each new operation to that operation's own trace, so a parked
  // process reports its reads instead of crediting the trace of the call that started it.
  attachCatalogTrace(trace: PerformanceTrace | undefined): void {
    this.catalogTrace = trace
    this.catalogResponses = 0
  }

  reusable(): boolean {
    return !this.failed && !this.closing && !this.closed && !this.child.stdin.destroyed && !this.child.stdin.writableEnded
  }

  stderrTail(): string {
    return this.stderr
  }
}

/**
 * C1: a kept Pi process is a session inside the shared registry: reuse, the idle window and the
 * recorded release reason are the same decisions every other Provider's pool makes. There is no
 * global cap, so a machine with many conversations keeps one process each instead of evicting.
 */
interface KeptRotomRpc {
  rpc: PiRpcProcess
  env: Record<string, string>
  profileId: string
  executable: string
  cwd: string
  sessionId: string
  resourceFingerprint: string
}

/** A pooled process reports why it went away, in the shared vocabulary. */
export type RotomReleaseReason = ProviderSessionReleaseReason

export interface RotomRpcPoolOptions {
  /** Product identity keeps Pi and Rotom pool keys and release records separate. */
  providerId?: 'pi' | 'rotom'
  /** `never` disables idle expiry only; exit, invalidation, stop and failure still release. */
  idleMs?: number | 'never'
  /** Host setting; an explicit positive SCRY_PI_IDLE_MS still wins. */
  idlePolicy?: 15 | 30 | 60 | 120 | 'never'
  /** The first time a session becomes reusable, so the host can record the open session. */
  onOpened?: (sessionId: string, at: number) => void
  onReleased?: (sessionId: string, reason: RotomReleaseReason, generation?: number, orchestrationKey?: string) => void
  /** G5: the kept process ended while it was still watching background tasks. */
  onBackgroundLost?: (record: ProviderBackgroundLostRecord) => void
}

export class RotomRpcPool {
  private readonly registry: ProviderSessionRegistry<KeptRotomRpc>
  private readonly providerId: 'pi' | 'rotom'

  get size(): number {
    return this.registry.size
  }

  constructor(options: RotomRpcPoolOptions = {}) {
    this.providerId = options.providerId ?? 'pi'
    const idleMs = options.idleMs === 'never'
      ? Number.POSITIVE_INFINITY
      : options.idleMs ?? piIdleWindowMs(process.env, options.idlePolicy)
    this.registry = new ProviderSessionRegistry<KeptRotomRpc>({
      provider: this.providerId,
      resumable: providerResumesSession(this.providerId),
      resumableIdleMs: idleMs,
      noResumeIdleMs: idleMs,
      idleConfirm: async (lease) => {
        const entry = this.registry.entries().find((candidate) => candidate.generation === lease.generation)
        if (!entry) return 'idle'
        const observer = entry.value.rpc.observer
        // A transport without a session observer (catalog doubles, other test doubles) simply has
        // nothing to probe; ordinary idle policy applies.
        if (!observer) return 'disabled'
        const answer = await observer.probeIdle()
        return answer.status === 'disabled' ? 'disabled' : answer.status
      },
      lifecycle: {
        onOpened: (record) => options.onOpened?.(record.sessionId, record.at),
        onReleased: (record) => options.onReleased?.(record.sessionId, record.reason, record.generation, record.orchestrationKey),
        onBackgroundLost: (record) => options.onBackgroundLost?.(record)
      }
    })
  }

  private key(profile: PiAgentProfile, cwd: string | undefined, sessionId: string, continuationKey?: string): string {
    return `${this.providerId}\0${profile.id}\0${profile.executable}\0${cwd ?? ''}\0${sessionId}\0${continuationKey ?? ''}`
  }

  async take(profile: PiAgentProfile, cwd: string | undefined, sessionId: string | undefined, env: Record<string, string>, continuationKey?: string, resourceFingerprint = 'none'): Promise<PiRpcProcess | undefined> {
    if (!sessionId) return undefined
    const entry = this.registry.get(this.key(profile, cwd, sessionId, continuationKey))
    if (!entry) return undefined
    const kept = entry.value
    // A live process cannot inherit a recovered proxy/PATH. Compare the sanitized
    // launch environment in memory only; never persist or log credential values.
    if (kept.rpc.reusable() && kept.resourceFingerprint === resourceFingerprint && isDeepStrictEqual(kept.env, env)) {
      this.registry.begin(entry)
      return kept.rpc
    }
    // Confirm the previous writer has exited before reopening the same native session.
    await this.registry.release(entry.key, 'error', entry.generation)
    return undefined
  }

  keep(
    profile: PiAgentProfile,
    cwd: string | undefined,
    sessionId: string,
    rpc: PiRpcProcess,
    env: Record<string, string>,
    continuationKey?: string,
    resourceFingerprint = 'none',
    orchestrationReleaseKey?: () => string
  ): void {
    if (!rpc.reusable()) {
      void rpc.close().catch(() => undefined)
      return
    }
    const key = this.key(profile, cwd, sessionId, continuationKey)
    const previous = this.registry.get(key)
    if (previous?.value.rpc === rpc) {
      // The same process came back: this turn reused the session, so it stays one generation.
      previous.value.env = env
      previous.value.resourceFingerprint = resourceFingerprint
      if (orchestrationReleaseKey) previous.orchestrationReleaseKey = orchestrationReleaseKey
      void this.registry.settle(previous, { reusable: true })
      return
    }
    if (previous) {
      // A different process under the same key replaces the old one. If the successor shares
      // the same orchestration credential, clear the old pointer before releasing so it stays live.
      const prevKey = previous.orchestrationReleaseKey?.()
      if (prevKey && orchestrationReleaseKey && prevKey === orchestrationReleaseKey()) {
        previous.orchestrationReleaseKey = undefined
      }
      void this.registry.release(key, 'replaced', previous.generation)
    }
    const entry = this.registry.adopt(key, {
      value: { rpc, env, profileId: profile.id, executable: profile.executable, cwd: cwd ?? '', sessionId, resourceFingerprint },
      sessionId,
      close: () => rpc.close(),
      ...(orchestrationReleaseKey ? { orchestrationReleaseKey } : {})
    })
    void this.registry.settle(entry, { reusable: true })
  }

  /** A kept process is still addressable by its native session after the launching run returned. */
  sessionObserver(context: ProviderContext): PiSessionObserver | undefined {
    const matches = this.entriesFor(context)
    return matches.length === 1 ? matches[0]!.value.rpc.observer : undefined
  }

  /** Live projections of kept processes, for a renderer that missed their late events. */
  activeBackgroundWork(): Array<{ context: ProviderContext; work: BackgroundWork }> {
    return this.registry.entries().flatMap((entry) => {
      const work = entry.value.rpc.observer?.sessionWork()
      if (!work || work.phase === 'inactive' || work.tasks.length === 0) return []
      return [{
        context: {
          providerId: this.providerId,
          ...(entry.value.profileId ? { agentProfileId: entry.value.profileId } : {}),
          ...(entry.value.cwd ? { cwd: entry.value.cwd } : {}),
          externalSessionId: entry.value.sessionId
        },
        work
      }]
    })
  }

  /** Exact-entry background sync: no scan by sessionId, so a reused profile cannot keep another entry pinned. */
  syncBackgroundTasks(profile: PiAgentProfile, cwd: string | undefined, sessionId: string, continuationKey: string | undefined, taskIds: readonly string[]): void {
    const entry = this.registry.get(this.key(profile, cwd, sessionId, continuationKey))
    if (entry) this.registry.noteBackgroundTasks(entry, taskIds, { endsWithProcess: true })
  }

  /**
   * G5: the child tasks this kept process still owes. The work ends with the process, so a release
   * while it owes them loses them; the note names them for the conversation that was waiting.
   */
  noteBackgroundTasks(sessionId: string, taskIds: readonly string[]): void {
    for (const entry of this.registry.entries()) {
      if (entry.value.sessionId === sessionId) this.registry.noteBackgroundTasks(entry, taskIds, { endsWithProcess: true })
    }
  }

  /** A kept process that failed is not a session: drop it without waiting on a dead child. */
  forget(sessionId: string): void {
    for (const entry of this.registry.entries()) {
      if (entry.value.sessionId === sessionId) void this.registry.release(entry.key, 'error', entry.generation)
    }
  }

  async invalidate(context: ProviderContext): Promise<void> {
    // A busy entry belongs to a turn still using that process. A native continuation or
    // background-pinned entry is also still in use even though its foreground run settled.
    // A workspace-wide reset (new conversation, catalog refresh) must keep that work alive;
    // an explicit session reset still releases the named session so a non-reusable process
    // is replaced instead of leaving two writers on the same native session.
    const preserveLiveWork = !context.externalSessionId
    const matches = this.entriesFor(context).filter((entry) =>
      !entry.busy &&
      (!preserveLiveWork || (entry.backgroundTasks === 0 && !entry.value.rpc.observer?.nativeTurnActive))
    )
    await Promise.all(matches.map((entry) => this.registry.release(entry.key, 'error', entry.generation)))
  }

  private entriesFor(context: ProviderContext): RegistrySession<KeptRotomRpc>[] {
    return this.registry.entries().filter((entry) =>
      ((entry.value.rpc as { providerId?: string }).providerId ?? this.providerId) === context.providerId &&
      entry.value.cwd === (context.cwd ?? '') &&
      (!context.agentProfileId || entry.value.profileId === context.agentProfileId) &&
      (!context.externalSessionId || entry.value.sessionId === context.externalSessionId)
    )
  }

  async dispose(): Promise<void> {
    await this.registry.closeAll('shutdown')
  }
}

export class PiRpcCommandError extends Error {
  constructor(readonly command: string, message: string) {
    super(message)
    this.name = 'PiRpcCommandError'
  }
}

export class PiRpcTransportError extends Error {
  constructor(readonly reason: 'timeout' | 'write' | 'process', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PiRpcTransportError'
  }
}

export class PiRecorderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PiRecorderError'
  }
}
