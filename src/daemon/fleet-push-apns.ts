import { connect, type ClientHttp2Session } from 'node:http2'
import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import type { FleetPushEnvironment, FleetPushKind } from './fleet-push-types'

export const FLEET_PUSH_APNS_HOST: Record<FleetPushEnvironment, string> = {
  production: 'api.push.apple.com',
  sandbox: 'api.sandbox.push.apple.com'
}

const DEFAULT_JWT_TTL_MS = 45 * 60 * 1000
const APNS_EXPIRATION_SECONDS = 60 * 60
const MAX_APNS_RESPONSE_BYTES = 8 * 1024
const MAX_REASON_LENGTH = 64

const NOTICE_BODY: Record<FleetPushKind, string> = {
  attention: '有任务需要你的决定',
  run_completed: '有任务已完成',
  run_failed: '有任务未完成'
}

export interface FleetPushApnsRequest {
  host: string
  path: string
  headers: Record<string, string>
  body: string
}

export interface FleetPushApnsResponse {
  status: number
  reason?: string
}

export interface FleetPushApnsTransport {
  send(request: FleetPushApnsRequest, options?: { signal?: AbortSignal }): Promise<FleetPushApnsResponse>
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url')
}

export function buildFleetPushPayload(kind: FleetPushKind): string {
  const body = NOTICE_BODY[kind]
  if (!body) throw new Error('invalid_kind')
  // Only an enum-selected fixed summary crosses the wire: no prompt, path,
  // run id, device token or arbitrary task text can enter this payload.
  return JSON.stringify({
    aps: { alert: { title: 'Scry', body }, sound: 'default' },
    scry: { kind }
  })
}

export function createFleetPushJwt(input: {
  teamId: string
  keyId: string
  privateKey: KeyObject
  issuedAtSeconds: number
}): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: input.keyId }))
  const claims = base64url(JSON.stringify({ iss: input.teamId, iat: input.issuedAtSeconds }))
  const signingInput = `${header}.${claims}`
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: input.privateKey,
    dsaEncoding: 'ieee-p1363'
  })
  return `${signingInput}.${base64url(signature)}`
}

// APNs provider tokens expire after 60 minutes. Cache one token for 45 minutes
// and refresh when the clock moves backwards as well, so a stale iat is never
// presented.
export class FleetPushApnsSigner {
  readonly #teamId: string
  readonly #keyId: string
  readonly #privateKey: KeyObject
  readonly #now: () => number
  readonly #ttlMs: number
  #cached?: { authorization: string; issuedAtSeconds: number }

  constructor(input: {
    teamId: string
    keyId: string
    privateKeyPem: string
    now?: () => number
    ttlMs?: number
  }) {
    this.#teamId = input.teamId
    this.#keyId = input.keyId
    this.#privateKey = createPrivateKey(input.privateKeyPem)
    this.#now = input.now ?? Date.now
    this.#ttlMs = input.ttlMs ?? DEFAULT_JWT_TTL_MS
  }

  authorization(nowMs = this.#now()): string {
    const issuedAtSeconds = Math.floor(nowMs / 1000)
    const cached = this.#cached
    if (cached && issuedAtSeconds >= cached.issuedAtSeconds &&
        (issuedAtSeconds - cached.issuedAtSeconds) * 1000 < this.#ttlMs) {
      return cached.authorization
    }
    const token = createFleetPushJwt({
      teamId: this.#teamId,
      keyId: this.#keyId,
      privateKey: this.#privateKey,
      issuedAtSeconds
    })
    const authorization = `bearer ${token}`
    this.#cached = { authorization, issuedAtSeconds }
    return authorization
  }
}

export function buildFleetPushApnsRequest(input: {
  environment: FleetPushEnvironment
  bundleId: string
  token: string
  kind: FleetPushKind
  authorization: string
  nowMs: number
}): FleetPushApnsRequest {
  const host = FLEET_PUSH_APNS_HOST[input.environment]
  const path = `/3/device/${input.token}`
  const expiration = Math.floor(input.nowMs / 1000) + APNS_EXPIRATION_SECONDS
  return {
    host,
    path,
    headers: {
      ':method': 'POST',
      ':path': path,
      authorization: input.authorization,
      'apns-topic': input.bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(expiration),
      'content-type': 'application/json'
    },
    body: buildFleetPushPayload(input.kind)
  }
}

export class Http2FleetPushApnsTransport implements FleetPushApnsTransport {
  readonly #timeoutMs: number
  readonly #connect: (url: string) => ClientHttp2Session

  constructor(options: { timeoutMs?: number; connect?: (url: string) => ClientHttp2Session } = {}) {
    this.#timeoutMs = options.timeoutMs ?? 10_000
    this.#connect = options.connect ?? ((url) => connect(url))
  }

  send(request: FleetPushApnsRequest, options: { signal?: AbortSignal } = {}): Promise<FleetPushApnsResponse> {
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new Error('apns_aborted'))
    return new Promise((resolve, reject) => {
      const session = this.#connect(`https://${request.host}`)
      let settled = false
      let timer: NodeJS.Timeout | undefined
      let abortListener: (() => void) | undefined
      const finish = (error?: Error, response?: FleetPushApnsResponse, force = false): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (signal && abortListener) signal.removeEventListener('abort', abortListener)
        if (force) {
          // A timeout or abort may still be waiting on TCP/TLS or a stalled stream;
          // destroy the session so the residual connection cannot linger.
          try { session.destroy() } catch { /* the session may already be destroyed */ }
        } else {
          try { session.close() } catch { /* the session may already be closed */ }
        }
        if (error) reject(error)
        else resolve(response ?? { status: 0 })
      }
      if (signal) {
        abortListener = () => finish(new Error('apns_aborted'), undefined, true)
        signal.addEventListener('abort', abortListener, { once: true })
      }
      timer = setTimeout(() => finish(new Error('apns_timeout'), undefined, true), this.#timeoutMs)
      session.on('error', () => finish(new Error('apns_transport_failed')))
      let stream
      try { stream = session.request(request.headers) } catch {
        finish(new Error('apns_transport_failed'))
        return
      }
      let status = 0
      const chunks: Buffer[] = []
      let bytes = 0
      stream.on('response', (headers) => {
        const raw = headers[':status']
        status = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isSafeInteger(status)) status = 0
      })
      stream.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (bytes + buffer.length > MAX_APNS_RESPONSE_BYTES) return
        bytes += buffer.length
        chunks.push(buffer)
      })
      stream.on('error', () => finish(new Error('apns_transport_failed')))
      stream.on('end', () => {
        let reason: string | undefined
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reason?: unknown }
          if (typeof body.reason === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(body.reason)) {
            reason = body.reason.slice(0, MAX_REASON_LENGTH)
          }
        } catch { /* an empty or non-JSON failure body leaves the status alone */ }
        finish(undefined, { status, ...(reason ? { reason } : {}) })
      })
      stream.end(request.body)
    })
  }
}
