/**
 * Host side of the optional Pi bridge.
 *
 * The bridge is a Scry-owned extension loaded only into real RPC runs. It exists for facts only
 * the Pi process can know: the in-process liveness registry and the extension's own task
 * snapshot. Everything here is bounded and fail-closed to "unsupported": a missing, malformed,
 * slow or incompatible bridge degrades one capability and keeps standard RPC working.
 *
 * The request directory is per process, 0700, and its path/nonce are removed by the extension
 * before any child process could inherit them. Replies travel on the reserved `setStatus` key,
 * never through tool output or the user transcript.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, realpath, rename, lstat, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PI_BRIDGE_STATUS_KEY = 'scry.pi.bridge.v1'
export const PI_BRIDGE_VERSION = 1
export const PI_BRIDGE_MAX_FRAME_BYTES = 16 * 1024
export const PI_BRIDGE_PROBE_TIMEOUT_MS = 5_000

export interface PiBridgeCapabilities {
  snapshot: boolean
  inspect: boolean
  resultDelivery: boolean
  stop: boolean
  stopAttempt?: boolean
  status: boolean
  liveness: boolean
  hostDelivery?: boolean
}

export const NO_PI_BRIDGE_CAPABILITIES: PiBridgeCapabilities = Object.freeze({
  snapshot: false, inspect: false, resultDelivery: false, stop: false, status: false, liveness: false
})

export interface PiBridgeFrame {
  v: 1
  instanceId: string
  sessionId: string | null
  seq: number
  type: 'ready' | 'reply' | 'task' | 'delivery' | 'gone'
  requestId?: string
  ok?: boolean
  data?: unknown
  error?: { code: string; message: string }
  capabilities?: PiBridgeCapabilities
  task?: unknown
  delivery?: unknown
  event?: string
}

export type PiBridgeReply =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string } }

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function isCapabilities(value: unknown): PiBridgeCapabilities | undefined {
  const raw = record(value)
  if (typeof raw.liveness !== 'boolean') return undefined
  const flag = (key: string): boolean => raw[key] === true
  return {
    snapshot: flag('snapshot'), inspect: flag('inspect'), resultDelivery: flag('resultDelivery'),
    stop: flag('stop'), status: flag('status'), liveness: flag('liveness'),
    ...(flag('stop') && flag('stopAttempt') ? { stopAttempt: true } : {}),
    ...(typeof raw.hostDelivery === 'boolean' ? { hostDelivery: raw.hostDelivery } : {})
  }
}

function sameCapabilities(a: PiBridgeCapabilities, b: PiBridgeCapabilities): boolean {
  return a.snapshot === b.snapshot && a.inspect === b.inspect && a.resultDelivery === b.resultDelivery &&
    a.stop === b.stop && a.stopAttempt === b.stopAttempt && a.status === b.status && a.liveness === b.liveness &&
    a.hostDelivery === b.hostDelivery
}

/** Strict framing: unknown versions, replayed sequences and other sessions are ignored. */
export function parseBridgeFrame(raw: unknown, sessionId: string): PiBridgeFrame | undefined {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > PI_BRIDGE_MAX_FRAME_BYTES) return undefined
  let value: unknown
  try { value = JSON.parse(raw) } catch { return undefined }
  const frame = record(value)
  if (frame.v !== PI_BRIDGE_VERSION) return undefined
  const instanceId = typeof frame.instanceId === 'string' ? frame.instanceId.trim() : ''
  if (!instanceId || instanceId.length > 128) return undefined
  const seq = frame.seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return undefined
  const frameSession = typeof frame.sessionId === 'string' ? frame.sessionId : null
  // Before the native session id is known an empty expectation accepts the frame; the observer
  // re-checks it once `bindSession` has run.
  if (frame.type !== 'ready' && sessionId !== '' && frameSession !== sessionId) return undefined
  if (frame.type !== 'ready' && frameSession === null) return undefined
  if (frame.type !== 'ready' && typeof frame.type !== 'string') return undefined
  if (!['ready', 'reply', 'task', 'delivery', 'gone'].includes(String(frame.type))) return undefined
  if (frame.type === 'reply') {
    const requestId = typeof frame.requestId === 'string' ? frame.requestId : ''
    if (!/^[a-f0-9]{8,64}$/.test(requestId)) return undefined
  }
  return {
    v: 1, instanceId, sessionId: frameSession, seq,
    type: frame.type as PiBridgeFrame['type'],
    ...(typeof frame.requestId === 'string' ? { requestId: frame.requestId } : {}),
    ...(typeof frame.ok === 'boolean' ? { ok: frame.ok } : {}),
    ...(frame.data !== undefined ? { data: frame.data } : {}),
    ...(isCapabilities(frame.capabilities) ? { capabilities: isCapabilities(frame.capabilities) } : {}),
    ...(frame.type === 'reply' && record(frame.error).code
      ? { error: {
          code: String(record(frame.error).code).slice(0, 64),
          message: String(record(frame.error).message ?? '').slice(0, 500)
        } }
      : {}),
    ...(frame.type === 'task' ? { task: frame.task } : {}),
    ...(frame.type === 'delivery' ? { delivery: frame.delivery } : {}),
    ...(typeof frame.event === 'string' ? { event: frame.event.slice(0, 32) } : {})
  }
}

/**
 * One request channel per Pi process. Created only when this run will spawn (never for a pool
 * hit or a probe), and disposed with the process.
 */
export class PiBridgeChannel {
  readonly env: Record<string, string>
  readonly nonce: string
  #dir: string
  #sessionId: string | undefined
  #pending = new Map<string, {
    resolve: (reply: PiBridgeReply) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  #instanceId: string | undefined
  #lastSeq = 0
  #closed = false
  #capabilities: PiBridgeCapabilities = NO_PI_BRIDGE_CAPABILITIES
  #onInstance: ((instanceId: string, capabilities: PiBridgeCapabilities) => void) | undefined
  #onGap: (() => void) | undefined
  #onFrame: ((frame: PiBridgeFrame) => void) | undefined

  private constructor(dir: string, nonce: string, sessionId: string | undefined) {
    this.#dir = dir
    this.nonce = nonce
    this.#sessionId = sessionId
    this.env = { SCRY_PI_BRIDGE_DIR: dir, SCRY_PI_BRIDGE_NONCE: nonce }
  }

  static async create(sessionId: string | undefined, options: { dir?: string } = {}): Promise<PiBridgeChannel> {
    const dir = options.dir ?? await mkdtemp(join(tmpdir(), 'scry-pi-bridge-'))
    await chmod(dir, 0o700)
    return new PiBridgeChannel(dir, randomBytes(16).toString('hex'), sessionId)
  }

  /** The native session id is established by the first `get_state`; bind it once. */
  bindSession(sessionId: string | undefined): void {
    if (!sessionId || this.#sessionId) return
    this.#sessionId = sessionId
  }

  get capabilities(): PiBridgeCapabilities {
    return this.#capabilities
  }

  get instanceId(): string | undefined {
    return this.#instanceId
  }

  get closed(): boolean {
    return this.#closed
  }

  handoff(options: {
    onInstance?: (instanceId: string, capabilities: PiBridgeCapabilities) => void
    onGap?: () => void
    onFrame?: (frame: PiBridgeFrame) => void
  }): void {
    this.#onInstance = options.onInstance
    this.#onGap = options.onGap
    this.#onFrame = options.onFrame
  }

  /** Return true when the event was the bridge's own frame, so it never reaches logs or widgets. */
  accept(event: Record<string, unknown>, now = Date.now()): boolean {
    if (this.#closed) return false
    if (event.type !== 'extension_ui_request' || event.method !== 'setStatus' || event.statusKey !== PI_BRIDGE_STATUS_KEY) return false
    const frame = parseBridgeFrame(event.statusText, this.#sessionId ?? '')
    if (!frame) return true
    if (frame.instanceId !== this.#instanceId) {
      if (this.#instanceId !== undefined) {
        // A new instance in the same process means the old one was reloaded; its answers are stale.
        this.#failPending({ ok: false, error: { code: 'instance_changed', message: 'bridge instance changed' } })
      }
      this.#instanceId = frame.instanceId
      this.#lastSeq = 0
      this.#capabilities = NO_PI_BRIDGE_CAPABILITIES
    }
    if (frame.seq <= this.#lastSeq) return true
    const gap = frame.seq !== this.#lastSeq + 1
    this.#lastSeq = frame.seq
    if (gap) this.#onGap?.()
    if (frame.type === 'ready' && frame.capabilities) {
      this.#capabilities = frame.capabilities
      this.#onInstance?.(frame.instanceId, frame.capabilities)
    }
    if (frame.type === 'gone') {
      this.#capabilities = NO_PI_BRIDGE_CAPABILITIES
      this.#failPending({ ok: false, error: { code: 'gone', message: 'bridge shut down' } })
    }
    if (frame.type === 'reply' && frame.requestId) {
      // A ping reply carries the same capability proof as the ready frame. The
      // ready frame can arrive before the host binds the native session and be
      // dropped, so learn the proof here instead of staying permanently blind.
      if (frame.ok) {
        const data = record(frame.data)
        const capabilities = isCapabilities(data.capabilities)
        if (capabilities) {
          const changed = this.#instanceId !== frame.instanceId || !sameCapabilities(this.#capabilities, capabilities)
          this.#instanceId = frame.instanceId
          this.#lastSeq = Math.max(this.#lastSeq, frame.seq)
          this.#capabilities = capabilities
          if (changed) this.#onInstance?.(frame.instanceId, capabilities)
        }
      }
      const pending = this.#pending.get(frame.requestId)
      if (pending) {
        this.#pending.delete(frame.requestId)
        clearTimeout(pending.timer)
        pending.resolve(frame.ok
          ? { ok: true, data: frame.data }
          : { ok: false, error: frame.error ?? { code: 'bridge_error', message: 'bridge rejected the request' } })
      }
      return true
    }
    this.#onFrame?.(frame)
    void now
    return true
  }

  request(op: 'ping' | 'probeIdle' | 'readTasks' | 'inspect' | 'stop', params: Record<string, unknown>, timeoutMs = PI_BRIDGE_PROBE_TIMEOUT_MS): Promise<PiBridgeReply> {
    if (this.#closed) return Promise.resolve({ ok: false, error: { code: 'closed', message: 'bridge channel closed' } })
    const requestId = randomBytes(16).toString('hex')
    const body = JSON.stringify({
      v: 1, requestId, op, params,
      ...(op === 'stop' ? { instanceId: this.#instanceId, sessionId: this.#sessionId } : {})
    })
    const target = join(this.#dir, `req-${requestId}.json`)
    const temporary = join(this.#dir, `.tmp-${requestId}`)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId)
        void rm(temporary, { force: true })
        resolve({ ok: false, error: { code: 'timeout', message: `${op} timed out` } })
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(requestId, { resolve, timer })
      void (async () => {
        try {
          await writeFile(temporary, body, { mode: 0o600 })
          await rename(temporary, target)
        } catch (error) {
          const pending = this.#pending.get(requestId)
          if (pending) {
            this.#pending.delete(requestId)
            clearTimeout(pending.timer)
            pending.resolve({ ok: false, error: { code: 'write_failed', message: String((error as Error).message).slice(0, 200) } })
          }
        }
      })()
    })
  }

  #failPending(reply: PiBridgeReply): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.resolve(reply)
      this.#pending.delete(id)
    }
  }

  async dispose(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#failPending({ ok: false, error: { code: 'closed', message: 'bridge channel closed' } })
    await rm(this.#dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const resourceCache = new Map<string, { digest: string; at: number }>()

/** Validates that the loaded file is the app-owned bridge: regular, not a link, bounded, stable. */
export async function piBridgeResource(path: string): Promise<{ path: string; digest: string } | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 256 * 1024) return undefined
    const canonical = await realpath(path)
    const cached = resourceCache.get(canonical)
    if (cached && cached.at === info.mtimeMs && cached.digest === digestOf(await readFile(path))) {
      return { path: canonical, digest: cached.digest }
    }
    const digest = createHash('sha256').update(await readFile(path)).digest('hex')
    resourceCache.set(canonical, { digest, at: info.mtimeMs })
    return { path: canonical, digest }
  } catch {
    return undefined
  }
}

function digestOf(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Probe scheduling: a timeout is `unknown`, never idle. The first unknown waits one minute, then
 * backs off toward the ordinary idle window instead of hammering a wedged process.
 */
export class PiBridgeProbe {
  #nextAt = 0
  #delay = 60_000

  get nextAt(): number {
    return this.#nextAt
  }

  afterUnknown(now: number, windowMs: number): void {
    this.#nextAt = now + this.#delay
    this.#delay = Math.min(Math.max(this.#delay * 2, 60_000), Math.max(60_000, windowMs))
  }

  afterAnswer(now: number): void {
    this.#nextAt = now + 60_000
    this.#delay = 60_000
  }
}
