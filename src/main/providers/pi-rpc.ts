import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type { ProviderContext } from '../../shared/provider'
import type { TraceEvent } from '../../shared/trace'
import { createPiRpcDecoder } from './pi-rpc-decoder'
import { PI_RPC_COMMAND_TIMEOUT_MS, PI_RPC_MAX_FRAME_BYTES } from './pi-runtime'
import {
  ProviderSessionRegistry,
  type ProviderBackgroundLostRecord,
  type ProviderSessionReleaseReason,
  type RegistrySession
} from '../../host-runtime/provider-sessions/session-registry'
import { idleWindowFor } from './session-pool-policy'
import { providerResumesSession } from './session-capabilities'
import { type JsonRecord } from './pi-shared'
import type { PiAgentProfile } from '../pi-agent-profiles'
import { PerformanceTrace } from '../performance-timing'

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
  private readonly failureListeners = new Set<(error: Error) => void>()
  private stderr = ''
  private requestSeq = 0
  private failed: Error | null = null
  private closing = false
  private closed = false
  private catalogResponses = 0
  private catalogTrace?: PerformanceTrace
  private readonly exited: Promise<void>

  private constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly profile: PiAgentProfile,
    private readonly maxFrameBytes = PI_RPC_MAX_FRAME_BYTES,
    catalogTrace?: PerformanceTrace
  ) {
    this.catalogTrace = catalogTrace
    if (catalogTrace) child.once('spawn', () => catalogTrace.mark('spawned'))
    this.exited = new Promise((resolve) => child.once('close', () => {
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

  static start(profile: PiAgentProfile, args: string[], env: Record<string, string>, cwd?: string, maxFrameBytes = PI_RPC_MAX_FRAME_BYTES, catalogTrace?: PerformanceTrace): PiRpcProcess {
    const child = spawn(profile.executable, args, {
      cwd: cwd || homedir(),
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    return new PiRpcProcess(child, profile, maxFrameBytes, catalogTrace)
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
    for (const listener of this.listeners) listener(message)
  }

  private fail(error: Error): void {
    if (this.failed) return
    this.failed = error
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
        this.exited,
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
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, 'SIGTERM')
      else this.child.kill('SIGTERM')
    } catch {
      try { this.child.kill('SIGTERM') } catch { /* already gone */ }
    }
  }

  abort(): void {
    this.fail(new Error('Pi RPC 已被用户中止'))
    this.terminate()
  }

  forceTerminate(): void {
    this.fail(new Error('Pi RPC 已被强制终止'))
    this.closing = true
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, 'SIGKILL')
      else this.child.kill('SIGKILL')
    } catch {
      try { this.child.kill('SIGKILL') } catch { /* already gone */ }
    }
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
}

/** A pooled process reports why it went away, in the shared vocabulary. */
export type RotomReleaseReason = ProviderSessionReleaseReason

export interface RotomRpcPoolOptions {
  idleMs?: number
  /** The first time a session becomes reusable, so the host can record the open session. */
  onOpened?: (sessionId: string, at: number) => void
  onReleased?: (sessionId: string, reason: RotomReleaseReason) => void
  /** G5: the kept process ended while it was still watching background tasks. */
  onBackgroundLost?: (record: ProviderBackgroundLostRecord) => void
}

export class RotomRpcPool {
  private readonly registry: ProviderSessionRegistry<KeptRotomRpc>

  get size(): number {
    return this.registry.size
  }

  constructor(options: RotomRpcPoolOptions = {}) {
    const idleMs = options.idleMs ?? idleWindowFor('pi', process.env, 'SCRY_PI_IDLE_MS')
    this.registry = new ProviderSessionRegistry<KeptRotomRpc>({
      provider: 'pi',
      resumable: providerResumesSession('pi'),
      resumableIdleMs: idleMs,
      noResumeIdleMs: idleMs,
      lifecycle: {
        onOpened: (record) => options.onOpened?.(record.sessionId, record.at),
        onReleased: (record) => options.onReleased?.(record.sessionId, record.reason),
        onBackgroundLost: (record) => options.onBackgroundLost?.(record)
      }
    })
  }

  private key(profile: PiAgentProfile, cwd: string | undefined, sessionId: string, continuationKey?: string): string {
    return `${profile.id}\0${profile.executable}\0${cwd ?? ''}\0${sessionId}\0${continuationKey ?? ''}`
  }

  async take(profile: PiAgentProfile, cwd: string | undefined, sessionId: string | undefined, env: Record<string, string>, continuationKey?: string): Promise<PiRpcProcess | undefined> {
    if (!sessionId) return undefined
    const entry = this.registry.get(this.key(profile, cwd, sessionId, continuationKey))
    if (!entry) return undefined
    const kept = entry.value
    // A live process cannot inherit a recovered proxy/PATH. Compare the sanitized
    // launch environment in memory only; never persist or log credential values.
    if (kept.rpc.reusable() && isDeepStrictEqual(kept.env, env)) {
      this.registry.begin(entry)
      return kept.rpc
    }
    // Confirm the previous writer has exited before reopening the same native session.
    await this.registry.release(entry.key, 'error', entry.generation)
    return undefined
  }

  keep(profile: PiAgentProfile, cwd: string | undefined, sessionId: string, rpc: PiRpcProcess, env: Record<string, string>, continuationKey?: string): void {
    if (!rpc.reusable()) {
      void rpc.close().catch(() => undefined)
      return
    }
    const key = this.key(profile, cwd, sessionId, continuationKey)
    const previous = this.registry.get(key)
    if (previous?.value.rpc === rpc) {
      // The same process came back: this turn reused the session, so it stays one generation.
      previous.value.env = env
      void this.registry.settle(previous, { reusable: true })
      return
    }
    if (previous) {
      // A different process under the same key replaces the old one, which is reported as replaced.
      void this.registry.release(key, 'replaced', previous.generation)
    }
    const entry = this.registry.adopt(key, {
      value: { rpc, env, profileId: profile.id, executable: profile.executable, cwd: cwd ?? '', sessionId },
      sessionId,
      close: () => rpc.close()
    })
    void this.registry.settle(entry, { reusable: true })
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
    // A busy entry belongs to a turn still using that process. Closing it surfaces in
    // that turn as "Pi RPC 已关闭"; only idle sessions are disposable warm state.
    const matches = this.entriesFor(context).filter((entry) => !entry.busy)
    await Promise.all(matches.map((entry) => this.registry.release(entry.key, 'error', entry.generation)))
  }

  private entriesFor(context: ProviderContext): RegistrySession<KeptRotomRpc>[] {
    return this.registry.entries().filter((entry) =>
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
