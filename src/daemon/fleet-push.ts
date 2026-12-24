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
}

export interface FleetPushService {
  readonly remoteRoute: AuthenticatedRemoteRoute
  status(): FleetPushStatus
  registrationStatus(peerCertificateSHA256: string): FleetPushRegistration
  register(peerCertificateSHA256: string, input: unknown): FleetPushRegistration
  revoke(peerCertificateSHA256: string): FleetPushRegistration
  revokePeer(peerCertificateSHA256: string): void
  notify(kind: FleetPushKind): Promise<FleetPushNotifyResult>
}

interface RegisterInput {
  token: unknown
  platform?: unknown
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
    const registered = store.get(peerCertificateSHA256) !== undefined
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

  const notify = async (kind: FleetPushKind): Promise<FleetPushNotifyResult> => {
    if (!isFleetPushKind(kind)) {
      return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'invalid_kind' }
    }
    const loaded = loadConfig(deps)
    if (!loaded.enabled) {
      return { status: 'disabled', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: loaded.reason }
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
      if (binding.environment !== loaded.config.environment || binding.bundleId !== loaded.config.bundleId) {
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
    let signer: FleetPushApnsSigner
    try {
      const privateKeyPem = await readFleetPushSigningKey(loaded.config, deps)
      signer = createSigner(loaded.config, privateKeyPem, deps)
    } catch {
      removeBindings()
      log('fleet-push notify status=failed reason=identity_unavailable')
      return { status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped, reason: 'identity_unavailable' }
    }
    let accepted = 0
    let failed = 0
    let rejected = 0
    for (const binding of eligible) {
      const nowMs = now()
      const request: FleetPushApnsRequest = buildFleetPushApnsRequest({
        environment: loaded.config.environment,
        bundleId: loaded.config.bundleId,
        token: binding.token,
        kind,
        authorization: signer.authorization(nowMs),
        nowMs
      })
      try {
        const reply = await transport.send(request)
        if (reply.status === 200) {
          // HTTP 200 means APNs accepted the request, not that the phone displayed it.
          accepted++
        } else if (reply.status === 410 || (reply.reason !== undefined && TOKEN_REJECT_REASONS.has(reply.reason))) {
          rejected++
          removals.set(binding.certificateSHA256, binding)
        } else {
          failed++
        }
      } catch {
        failed++
      }
    }
    removeBindings()
    const statusValue: FleetPushNotifyResult['status'] = accepted > 0
      ? (failed > 0 || rejected > 0 ? 'partial' : 'accepted')
      : 'failed'
    log(`fleet-push notify status=${statusValue} accepted=${accepted} failed=${failed} rejected=${rejected} skipped=${skipped}`)
    return { status: statusValue, accepted, failed, rejected, skipped }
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
