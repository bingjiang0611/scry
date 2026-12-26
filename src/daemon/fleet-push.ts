import { join } from 'node:path'
import {
  FLEET_PUSH_CONFIG_FILE,
  loadFleetPushConfig,
  readFleetPushSigningKey,
  type FleetPushConfig
} from './fleet-push-config'
import {
  FleetPushBindingStore,
  normalizeApnsDeviceToken,
  type FleetPushBinding
} from './fleet-push-store'
import {
  buildFleetPushApnsRequest,
  FleetPushApnsSigner,
  Http2FleetPushApnsTransport,
  type FleetPushApnsRequest,
  type FleetPushApnsTransport
} from './fleet-push-apns'
import { createFleetPushRemoteRoute } from './fleet-push-remote'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import {
  FleetPushError,
  isFleetPushKind,
  type FleetPushKind,
  type FleetPushNotifyOptions,
  type FleetPushNotifyResult,
  type FleetPushRegistration,
  type FleetPushStatus
} from './fleet-push-types'

const HASH = /^[0-9a-f]{64}$/
const TOKEN_REJECT_REASONS = new Set([
  'BadDeviceToken',
  'Unregistered',
  'DeviceTokenNotForTopic'
])
// A notify call sends to a bounded number of bindings at once and gives the whole
// send loop a finite budget so one slow transport cannot pin the background queue.
export const FLEET_PUSH_NOTIFY_CONCURRENCY = 4
export const FLEET_PUSH_NOTIFY_BUDGET_MS = 15_000

export interface FleetPushServiceDependencies {
  stateDirectory: string
  configPath?: string
  // True only when the verified peer certificate is an active paired grant.
  authorizesDevice: (peerCertificateSHA256: string) => boolean
  transport?: FleetPushApnsTransport
  readKeychainSecret?: (service: string, account: string) => Promise<string>
  platform?: NodeJS.Platform
  now?: () => number
  log?: (line: string) => void
  /** Total send-loop budget for one notify call; defaults to 15 seconds. */
  notifyBudgetMs?: number
}

export interface FleetPushService {
  readonly remoteRoute: AuthenticatedRemoteRoute
  status(): FleetPushStatus
  registrationStatus(peerCertificateSHA256: string): FleetPushRegistration
  register(peerCertificateSHA256: string, input: unknown): FleetPushRegistration
  revoke(peerCertificateSHA256: string): FleetPushRegistration
  revokePeer(peerCertificateSHA256: string): void
  notify(kind: FleetPushKind, options?: FleetPushNotifyOptions): Promise<FleetPushNotifyResult>
}

interface RegisterInput {
  token: unknown
  platform?: unknown
}

function bindingMatchesConfig(binding: FleetPushBinding, config: FleetPushConfig): boolean {
  return binding.environment === config.environment && binding.bundleId === config.bundleId
}

function loadConfig(deps: FleetPushServiceDependencies) {
  return loadFleetPushConfig({
    configPath: deps.configPath ?? join(deps.stateDirectory, FLEET_PUSH_CONFIG_FILE),
    ...(deps.platform ? { platform: deps.platform } : {}),
    keychainAvailable: deps.readKeychainSecret !== undefined || (deps.platform ?? process.platform) === 'darwin'
  })
}

// A single Mac daemon may run several sends; bindings stay small and a notify
// is bounded to the stored device count. Never put a token, key or task body in
// a log line or returned status.
export function createFleetPush(deps: FleetPushServiceDependencies): FleetPushService {
  const store = new FleetPushBindingStore(deps.stateDirectory)
  const transport = deps.transport ?? new Http2FleetPushApnsTransport()
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => undefined)

  const status = (): FleetPushStatus => {
    const loaded = loadConfig(deps)
    return loaded.enabled ? { enabled: true } : { enabled: false, reason: loaded.reason }
  }

  const registrationStatus = (peerCertificateSHA256: string): FleetPushRegistration => {
    const loaded = loadConfig(deps)
    const binding = store.get(peerCertificateSHA256)
    // A binding written under an older environment or bundleId cannot be sent
    // to by notify, so status must report it unregistered and let the device
    // register again with the current config instead of claiming success.
    const registered = loaded.enabled
      ? binding !== undefined && bindingMatchesConfig(binding, loaded.config)
      : binding !== undefined
    return loaded.enabled
      ? { enabled: true, registered }
      : { enabled: false, registered, reason: loaded.reason }
  }

  const register = (peerCertificateSHA256: string, input: unknown): FleetPushRegistration => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new FleetPushError('invalid_push_token')
    const value = input as RegisterInput
    if (value.platform !== undefined && value.platform !== 'ios') throw new FleetPushError('invalid_push_token')
    const token = normalizeApnsDeviceToken(value.token)
    if (!token) throw new FleetPushError('invalid_push_token')
    if (!HASH.test(peerCertificateSHA256) || !deps.authorizesDevice(peerCertificateSHA256)) {
      throw new FleetPushError('device_not_authorized')
    }
    const loaded = loadConfig(deps)
    if (!loaded.enabled) throw new FleetPushError('fleet_push_disabled')
    store.upsert({
      certificateSHA256: peerCertificateSHA256,
      token,
      environment: loaded.config.environment,
      bundleId: loaded.config.bundleId,
      updatedAt: now()
    })
    log('fleet-push register result=registered')
    return { enabled: true, registered: true }
  }

  const revoke = (peerCertificateSHA256: string): FleetPushRegistration => {
    const removed = store.remove(peerCertificateSHA256)
    const loaded = loadConfig(deps)
    if (removed) log('fleet-push revoke result=removed')
    return loaded.enabled
      ? { enabled: true, registered: false }
      : { enabled: false, registered: false, reason: loaded.reason }
  }

  const revokePeer = (peerCertificateSHA256: string): void => {
    try {
      if (store.remove(peerCertificateSHA256)) log('fleet-push revoke result=removed')
    } catch {
      // Send-time authorization still rejects a revoked grant; the hook never
      // blocks device revocation.
      log('fleet-push revoke result=store_failed')
    }
  }

  const abortedResult = (skipped: number): FleetPushNotifyResult => ({
    status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped, reason: 'aborted'
  })

  const notify = async (
    kind: FleetPushKind,
    options: FleetPushNotifyOptions = {}
  ): Promise<FleetPushNotifyResult> => {
    if (!isFleetPushKind(kind)) {
      return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'invalid_kind' }
    }
    const loaded = loadConfig(deps)
    if (!loaded.enabled) {
      return { status: 'disabled', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: loaded.reason }
    }
    const budgetMs = Math.max(1, Math.floor(deps.notifyBudgetMs ?? FLEET_PUSH_NOTIFY_BUDGET_MS))
    const deadline = Math.min(options.deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + budgetMs)
    // One shared stop for the whole call. Once the deadline timer or the caller
    // abort fires, it stays stopped even if the timer fired a tick before
    // Date.now reaches the deadline, so no worker can start another batch.
    const stop = createNotifyStop(options.signal, deadline)
    try {
      if (stop.stopped()) {
        log('fleet-push notify status=failed reason=aborted')
        return abortedResult(0)
      }
      let bindings: FleetPushBinding[]
      try { bindings = store.read() } catch {
        log('fleet-push notify status=failed reason=store_unavailable')
        return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'store_unavailable' }
      }
      // Snapshot bindings to remove, keyed by certificate. Cleanup is a compare-and-swap:
      // a binding re-registered while sends are in flight must survive the cleanup.
      const removals = new Map<string, FleetPushBinding>()
      let skipped = 0
      const eligible: FleetPushBinding[] = []
      for (const binding of bindings) {
        if (!deps.authorizesDevice(binding.certificateSHA256)) {
          removals.set(binding.certificateSHA256, binding)
          skipped++
          continue
        }
        if (!bindingMatchesConfig(binding, loaded.config)) {
          skipped++
          continue
        }
        eligible.push(binding)
      }
      const removeBindings = (): void => {
        if (removals.size === 0) return
        try { store.removeUnchanged(removals.values()) } catch { log('fleet-push notify cleanup=store_failed') }
      }
      if (eligible.length === 0) {
        removeBindings()
        log(`fleet-push notify status=no_devices accepted=0 failed=0 rejected=0 skipped=${skipped}`)
        return { status: 'no_devices', accepted: 0, failed: 0, rejected: 0, skipped }
      }
      if (stop.stopped()) {
        removeBindings()
        log(`fleet-push notify status=failed reason=aborted skipped=${skipped}`)
        return abortedResult(skipped)
      }
      let signer: FleetPushApnsSigner
      const keyResult = await readSigningKeyWithinBudget(loaded.config, deps, stop.signal)
      if (keyResult.kind === 'aborted') {
        removeBindings()
        log(`fleet-push notify status=failed reason=aborted skipped=${skipped}`)
        return abortedResult(skipped)
      }
      if (keyResult.kind === 'identity_unavailable') {
        removeBindings()
        log('fleet-push notify status=failed reason=identity_unavailable')
        return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped, reason: 'identity_unavailable' }
      }
      try { signer = createSigner(loaded.config, keyResult.pem, deps) } catch {
        removeBindings()
        log('fleet-push notify status=failed reason=identity_unavailable')
        return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped, reason: 'identity_unavailable' }
      }
      if (stop.stopped()) {
        removeBindings()
        log(`fleet-push notify status=failed reason=aborted skipped=${skipped}`)
        return abortedResult(skipped)
      }
      let accepted = 0
      let failed = 0
      let rejected = 0
      await mapConcurrent(eligible, FLEET_PUSH_NOTIFY_CONCURRENCY, async (binding) => {
        // No new send starts once the caller aborts or the shared budget expires.
        if (stop.stopped()) {
          failed++
          return
        }
        // Re-check the grant and the stored binding snapshot immediately before
        // each send: a revoke or token/config replacement during keychain read or
        // another in-flight batch must not send the old snapshot.
        if (!deps.authorizesDevice(binding.certificateSHA256)) {
          removals.set(binding.certificateSHA256, binding)
          skipped++
          return
        }
        let current: boolean
        try { current = store.isCurrent(binding) } catch {
          failed++
          return
        }
        if (!current) {
          skipped++
          return
        }
        if (stop.stopped()) {
          failed++
          return
        }
        const nowMs = now()
        const request: FleetPushApnsRequest = buildFleetPushApnsRequest({
          environment: loaded.config.environment,
          bundleId: loaded.config.bundleId,
          token: binding.token,
          kind,
          authorization: signer.authorization(nowMs),
          nowMs
        })
        // Signing is synchronous and can consume the remaining budget after
        // the check above; never launch a send past the deadline.
        if (stop.stopped()) {
          failed++
          return
        }
        const outcome = await sendFleetPushWithinBudget(transport, request, stop.signal)
        if (outcome === 'accepted') {
          // HTTP 200 means APNs accepted the request, not that the phone displayed it.
          accepted++
        } else if (outcome === 'rejected') {
          rejected++
          removals.set(binding.certificateSHA256, binding)
        } else {
          failed++
        }
      })
      removeBindings()
      const statusValue: FleetPushNotifyResult['status'] = accepted > 0
        ? (failed > 0 || rejected > 0 ? 'partial' : 'accepted')
        : failed > 0 || rejected > 0
          ? 'failed'
          : skipped > 0 ? 'no_devices' : 'failed'
      log(`fleet-push notify status=${statusValue} accepted=${accepted} failed=${failed} rejected=${rejected} skipped=${skipped}`)
      return { status: statusValue, accepted, failed, rejected, skipped }
    } finally {
      stop.dispose()
    }
  }

  const remoteRoute = createFleetPushRemoteRoute({ registrationStatus, register, revoke })
  return {
    remoteRoute,
    status,
    registrationStatus,
    register,
    revoke,
    revokePeer,
    notify
  }
}

function createSigner(config: FleetPushConfig, privateKeyPem: string, deps: FleetPushServiceDependencies): FleetPushApnsSigner {
  return new FleetPushApnsSigner({
    teamId: config.teamId,
    keyId: config.keyId,
    privateKeyPem,
    ...(deps.now ? { now: deps.now } : {})
  })
}

async function mapConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const runners = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    for (;;) {
      const current = index
      index += 1
      if (current >= items.length) return
      await worker(items[current] as T)
    }
  })
  await Promise.all(runners)
}

interface NotifyStop {
  readonly signal: AbortSignal
  // Aborts the shared signal when wall time has reached the deadline even if
  // the timer has not fired yet.
  stopped(): boolean
  dispose(): void
}

// Owns the single deadline timer and caller-abort listener for one notify call.
// Aborting the shared signal is the only stop state, so an early-firing timer
// and a synchronous deadline check converge on the same terminal state.
function createNotifyStop(upstream: AbortSignal | undefined, deadline: number): NotifyStop {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const stopNow = (): void => {
    if (controller.signal.aborted) return
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    controller.abort()
  }
  if (upstream?.aborted) {
    stopNow()
  } else {
    upstream?.addEventListener('abort', stopNow, { once: true })
    const remaining = deadline - Date.now()
    if (remaining <= 0) stopNow()
    else timer = setTimeout(stopNow, remaining)
  }
  return {
    signal: controller.signal,
    stopped: () => {
      if (!controller.signal.aborted && Date.now() >= deadline) stopNow()
      return controller.signal.aborted
    },
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      upstream?.removeEventListener('abort', stopNow)
    }
  }
}

// Race one send against the shared notify stop. The send promise keeps a
// terminal handler attached, so a late rejection is consumed instead of
// surfacing as an unhandled rejection; timed-out sends are not retried and the
// abort signal lets the real HTTP/2 transport destroy its session.
async function sendFleetPushWithinBudget(
  transport: FleetPushApnsTransport,
  request: FleetPushApnsRequest,
  signal: AbortSignal
): Promise<'accepted' | 'rejected' | 'failed'> {
  if (signal.aborted) return 'failed'
  const sendController = new AbortController()
  let send: Promise<{ status: number; reason?: string }>
  try {
    send = Promise.resolve(transport.send(request, { signal: sendController.signal }))
  } catch {
    return 'failed'
  }
  const observed = send.then(
    (reply): 'accepted' | 'rejected' | 'failed' => {
      if (reply.status === 200) return 'accepted'
      if (reply.status === 410 || (reply.reason !== undefined && TOKEN_REJECT_REASONS.has(reply.reason))) {
        return 'rejected'
      }
      return 'failed'
    },
    (): 'failed' => 'failed'
  )
  let stopNow: (() => void) | undefined
  const stop = new Promise<'failed'>((resolve) => {
    stopNow = () => {
      sendController.abort()
      resolve('failed')
    }
    if (signal.aborted) {
      stopNow()
      return
    }
    signal.addEventListener('abort', stopNow, { once: true })
  })
  try {
    return await Promise.race([observed, stop])
  } finally {
    if (stopNow) signal.removeEventListener('abort', stopNow)
  }
}

type SigningKeyRead =
  | { kind: 'ok'; pem: string }
  | { kind: 'identity_unavailable' }
  | { kind: 'aborted' }

// Keep an aborted or timed-out keychain read from letting a late return continue
// into a send batch.
async function readSigningKeyWithinBudget(
  config: FleetPushConfig,
  deps: FleetPushServiceDependencies,
  signal: AbortSignal
): Promise<SigningKeyRead> {
  if (signal.aborted) return { kind: 'aborted' }
  let onAbort: (() => void) | undefined
  const stopped = new Promise<SigningKeyRead>((resolve) => {
    onAbort = () => resolve({ kind: 'aborted' })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const read = readFleetPushSigningKey(config, {
    ...(deps.readKeychainSecret ? { readKeychainSecret: deps.readKeychainSecret } : {}),
    signal
  }).then(
    (pem): SigningKeyRead => ({ kind: 'ok', pem }),
    (): SigningKeyRead => ({ kind: 'identity_unavailable' })
  )
  try {
    const result = await Promise.race([read, stopped])
    return signal.aborted ? { kind: 'aborted' } : result
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
