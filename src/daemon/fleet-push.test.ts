import 'reflect-metadata'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync, verify } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ClientHttp2Session } from 'node:http2'
import { createFleetPush, FLEET_PUSH_NOTIFY_CONCURRENCY, type FleetPushService } from './fleet-push'
import { createFleetPushRemoteRoute } from './fleet-push-remote'
import {
  buildFleetPushPayload,
  FleetPushApnsSigner,
  Http2FleetPushApnsTransport,
  type FleetPushApnsRequest,
  type FleetPushApnsResponse,
  type FleetPushApnsTransport
} from './fleet-push-apns'
import { FleetPushError } from './fleet-push-types'
import { normalizeApnsDeviceToken } from './fleet-push-store'
import { requestOn, withPairedHost } from '../main/remote/desktop-host-fixtures'
import type { RemoteHostService } from '../main/remote/remote-host-service'

const PEER_A = 'a'.repeat(64)
const PEER_B = 'b'.repeat(64)
const TOKEN_A = 'AB'.repeat(32)
const TOKEN_B = 'CD'.repeat(32)
const TOKEN_C = 'EF'.repeat(32)
const PEM_HEADER = '-----BEGIN PRIVATE KEY-----'

const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const privateKeyPem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

let directory: string
let configPath: string
let keyPath: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'scry-fleet-push-'))
  keyPath = join(directory, 'AuthKey_TESTKEY123.p8')
  configPath = join(directory, 'fleet-push.json')
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

function writePrivate(path: string, value: string, mode = 0o600): void {
  writeFileSync(path, value, { mode })
  chmodSync(path, mode)
}

function writeConfig(overrides: Record<string, unknown> = {}, options: { mode?: number; identity?: unknown } = {}): void {
  writePrivate(keyPath, privateKeyPem)
  writePrivate(configPath, JSON.stringify({
    version: 1,
    bundleId: 'com.scry.remote',
    teamId: 'TEAMID1234',
    keyId: 'KEYID12345',
    environment: 'sandbox',
    identity: options.identity ?? { kind: 'file', path: keyPath },
    ...overrides
  }), options.mode ?? 0o600)
}

function fakeTransport(replies: FleetPushApnsResponse[] = [], sent: FleetPushApnsRequest[] = []): FleetPushApnsTransport {
  return {
    async send(request) {
      sent.push(request)
      return replies.shift() ?? { status: 200 }
    }
  }
}

function fakeApnsSession(events: string[]): ClientHttp2Session {
  const session = new EventEmitter() as EventEmitter & {
    request(headers: unknown): EventEmitter & { end(body: string): void }
    close(): void
    destroy(): void
  }
  const stream = Object.assign(new EventEmitter(), { end() {} })
  session.request = () => stream
  session.close = () => { events.push('close') }
  session.destroy = () => { events.push('destroy') }
  return session as unknown as ClientHttp2Session
}

function service(options: {
  authorizes?: (peer: string) => boolean
  transport?: FleetPushApnsTransport
  now?: () => number
  readKeychainSecret?: (service: string, account: string) => Promise<string>
  platform?: NodeJS.Platform
  configPath?: string
  notifyBudgetMs?: number
} = {}): FleetPushService {
  return createFleetPush({
    stateDirectory: directory,
    configPath: options.configPath ?? configPath,
    authorizesDevice: options.authorizes ?? (() => true),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.notifyBudgetMs !== undefined ? { notifyBudgetMs: options.notifyBudgetMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.readKeychainSecret ? { readKeychainSecret: options.readKeychainSecret } : {}),
    ...(options.platform ? { platform: options.platform } : {})
  })
}

describe('fleet push configuration and disabled state', () => {
  it('reports unconfigured explicitly and refuses registration without claiming acceptance', async () => {
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([], sent) })
    expect(push.status()).toEqual({ enabled: false, reason: 'not_configured' })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: false, registered: false, reason: 'not_configured' })
    expect(() => push.register(PEER_A, { token: TOKEN_A, platform: 'ios' })).toThrow(FleetPushError)
    try { push.register(PEER_A, { token: TOKEN_A, platform: 'ios' }) } catch (error) {
      expect((error as FleetPushError).code).toBe('fleet_push_disabled')
    }
    expect(await push.notify('attention')).toMatchObject({ status: 'disabled', accepted: 0, failed: 0, skipped: 0, reason: 'not_configured' })
    expect(sent).toEqual([])
  })

  it('fails closed for unsafe config or identity permissions and malformed config', () => {
    writeConfig({}, { mode: 0o644 })
    expect(service().status()).toEqual({ enabled: false, reason: 'invalid_config' })

    writeConfig()
    chmodSync(keyPath, 0o644)
    expect(service().status()).toEqual({ enabled: false, reason: 'identity_unavailable' })

    writeConfig()
    writePrivate(keyPath, 'not a private key')
    expect(service().status()).toMatchObject({ enabled: true })
    writePrivate(keyPath, `${PEM_HEADER}\nAAAA\n`)
    expect(service().status()).toEqual({ enabled: true })

    writePrivate(configPath, JSON.stringify({
      version: 1, bundleId: 'com.scry.remote', teamId: 'TEAMID1234', keyId: 'KEYID12345',
      environment: 'sandbox', identity: { kind: 'file', path: keyPath }, extra: true
    }))
    expect(service().status()).toEqual({ enabled: false, reason: 'invalid_config' })
  })

  it('supports a keychain identity reference without exposing the secret', async () => {
    writeConfig({ identity: { kind: 'keychain', service: 'com.scry.remote.apns', account: 'AuthKey_TESTKEY123' } })
    const sent: FleetPushApnsRequest[] = []
    const logs: string[] = []
    let reads = 0
    const push = createFleetPush({
      stateDirectory: directory,
      configPath,
      authorizesDevice: () => true,
      transport: fakeTransport([], sent),
      readKeychainSecret: async (serviceName, account) => {
        reads++
        expect(serviceName).toBe('com.scry.remote.apns')
        expect(account).toBe('AuthKey_TESTKEY123')
        return privateKeyPem
      },
      log: (line) => logs.push(line)
    })
    expect(push.status()).toEqual({ enabled: true })
    expect(push.register(PEER_A, { token: TOKEN_A })).toEqual({ enabled: true, registered: true })
    const result = await push.notify('run_completed')
    expect(result).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(result).not.toHaveProperty('delivered')
    expect(reads).toBe(1)
    expect(sent).toHaveLength(1)
    const serialized = JSON.stringify({ status: push.status(), registration: push.registrationStatus(PEER_A), result, logs })
    expect(serialized).not.toContain(privateKeyPem)
    expect(serialized).not.toContain(TOKEN_A.toLowerCase())
    expect(serialized).not.toContain('com.scry.remote.apns')
  })

  it('reports keychain unsupported on non-macOS when no reader is injected', () => {
    writeConfig({ identity: { kind: 'keychain', service: 'svc', account: 'acct' } })
    const push = service({ platform: 'linux' })
    expect(push.status()).toEqual({ enabled: false, reason: 'keychain_unavailable' })
  })
})

describe('fleet push binding store and registration', () => {
  it('binds each authenticated peer to its own token and revokes idempotently', () => {
    writeConfig()
    const push = service()
    const tokenA = normalizeApnsDeviceToken(TOKEN_A)
    expect(tokenA).toBe(TOKEN_A.toLowerCase())
    expect(normalizeApnsDeviceToken('not-hex')).toBeNull()

    expect(push.register(PEER_A, { token: TOKEN_A, platform: 'ios' })).toEqual({ enabled: true, registered: true })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: false })
    expect(() => push.register(PEER_A, { token: 'xyz', platform: 'ios' })).toThrow(FleetPushError)
    expect(() => push.register(PEER_B, { token: TOKEN_B, platform: 'android' })).toThrow(FleetPushError)

    // One physical token cannot remain bound to two grants.
    push.register(PEER_B, { token: TOKEN_A, platform: 'ios' })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: true })

    expect(push.revoke(PEER_B)).toEqual({ enabled: true, registered: false })
    expect(push.revoke(PEER_B)).toEqual({ enabled: true, registered: false })
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: false })
  })

  it('rejects registration from a peer the authorizer refuses', () => {
    writeConfig()
    const push = service({ authorizes: () => false })
    expect(() => push.register(PEER_A, { token: TOKEN_A })).toThrow(FleetPushError)
    try { push.register(PEER_A, { token: TOKEN_A }) } catch (error) {
      expect((error as FleetPushError).code).toBe('device_not_authorized')
    }
  })

  it('fails closed when the persisted bindings file is corrupt', async () => {
    writeConfig()
    writePrivate(join(directory, 'fleet-push-bindings.json'), '{"version":1,"bindings":[{"bad":true}]}')
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([], sent) })
    expect(() => push.registrationStatus(PEER_A)).toThrow(FleetPushError)
    expect(await push.notify('attention')).toMatchObject({ status: 'failed', accepted: 0, reason: 'store_unavailable' })
    expect(sent).toEqual([])
  })

  it('reports a binding from an old environment or bundleId as unregistered and allows re-registration', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([], sent) })
    push.register(PEER_A, { token: TOKEN_A, platform: 'ios' })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })

    writeConfig({ environment: 'production' })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(await push.notify('attention')).toEqual({ status: 'no_devices', accepted: 0, failed: 0, rejected: 0, skipped: 1 })
    expect(sent).toEqual([])

    writeConfig({ environment: 'production', bundleId: 'com.scry.remote.next' })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(push.register(PEER_A, { token: TOKEN_B, platform: 'ios' })).toEqual({ enabled: true, registered: true })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    expect(await push.notify('attention')).toEqual({ status: 'accepted', accepted: 1, failed: 0, rejected: 0, skipped: 0 })
    expect(sent[0]).toMatchObject({ host: 'api.push.apple.com', path: `/3/device/${TOKEN_B.toLowerCase()}` })
    expect(sent[0]?.headers['apns-topic']).toBe('com.scry.remote.next')
  })

  it('does not let an in-flight rejection delete a token re-registered under a changed config', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    let calls = 0
    const push = service({
      transport: {
        async send(request) {
          sent.push(request)
          calls++
          if (calls === 1) {
            writeConfig({ environment: 'production', bundleId: 'com.scry.remote.next' })
            push.register(PEER_A, { token: TOKEN_B })
            return { status: 410, reason: 'Unregistered' }
          }
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    const result = await push.notify('attention')
    expect(result).toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 1, skipped: 0 })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    expect(await push.notify('attention')).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(sent.at(-1)).toMatchObject({ host: 'api.push.apple.com', path: `/3/device/${TOKEN_B.toLowerCase()}` })
  })
})

describe('fleet push APNs acceptance', () => {
  it('sends only a fixed minimal summary over standard APNs HTTP/2 and counts only HTTP 200 as accepted', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([{ status: 200 }, { status: 503, reason: 'ServiceUnavailable' }], sent) })
    push.register(PEER_A, { token: TOKEN_A })
    push.register(PEER_B, { token: TOKEN_B })
    const result = await push.notify('attention')
    expect(result).toEqual({ status: 'partial', accepted: 1, failed: 1, rejected: 0, skipped: 0 })
    expect(sent).toHaveLength(2)
    const request = sent[0]
    expect(request.host).toBe('api.sandbox.push.apple.com')
    expect(request.path).toBe(`/3/device/${TOKEN_A.toLowerCase()}`)
    expect(request.headers).toMatchObject({
      ':method': 'POST',
      ':path': `/3/device/${TOKEN_A.toLowerCase()}`,
      'apns-topic': 'com.scry.remote',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json'
    })
    const authorization = request.headers.authorization
    expect(authorization).toMatch(/^bearer [^.]+\.[^.]+\.[^.]+$/)
    const jwt = authorization.slice('bearer '.length)
    const [header, claims, signature] = jwt.split('.')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))).toEqual({ alg: 'ES256', kid: 'KEYID12345' })
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))).toMatchObject({ iss: 'TEAMID1234' })
    expect(verify('sha256', Buffer.from(`${header}.${claims}`), {
      key: keyPair.publicKey,
      dsaEncoding: 'ieee-p1363'
    }, Buffer.from(signature, 'base64url'))).toBe(true)
    expect(request.body).toBe(buildFleetPushPayload('attention'))
    const body = JSON.parse(request.body)
    expect(Object.keys(body).sort()).toEqual(['aps', 'scry'])
    expect(Object.keys(body.aps.alert).sort()).toEqual(['body', 'title'])
    expect(body.scry).toEqual({ kind: 'attention' })
    expect(body.aps.alert.body).not.toContain(TOKEN_A)
    expect(request.body).not.toContain('prompt')
    expect(request.headers.authorization).not.toContain(privateKeyPem)
  })

  it('removes rejected tokens on 410/Unregistered and prunes revoked grants before sending', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    let allowed = true
    const push = service({
      authorizes: () => allowed,
      transport: fakeTransport([{ status: 410, reason: 'Unregistered' }, { status: 200 }], sent)
    })
    push.register(PEER_A, { token: TOKEN_A })
    push.register(PEER_B, { token: TOKEN_B })
    const second = await push.notify('run_completed')
    expect(second).toEqual({ status: 'partial', accepted: 1, failed: 0, rejected: 1, skipped: 0 })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: true })

    allowed = false
    const callsBefore = sent.length
    const third = await push.notify('run_failed')
    expect(third).toEqual({ status: 'no_devices', accepted: 0, failed: 0, rejected: 0, skipped: 1 })
    expect(sent).toHaveLength(callsBefore)
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: false })
  })

  it('keeps a token registered while a rejected token was in flight', async () => {
    writeConfig()
    const rejections: FleetPushApnsResponse[] = [
      { status: 410, reason: 'Unregistered' },
      { status: 400, reason: 'BadDeviceToken' },
      { status: 400, reason: 'DeviceTokenNotForTopic' }
    ]
    const sent: FleetPushApnsRequest[] = []
    const push = service({
      transport: {
        async send(request) {
          sent.push(request)
          const reply: FleetPushApnsResponse = rejections[sent.length - 1] ?? { status: 200 }
          if (reply.status !== 200) push.register(PEER_A, { token: TOKEN_C })
          return reply
        }
      }
    })
    for (let attempt = 0; attempt < rejections.length; attempt++) {
      push.register(PEER_A, { token: TOKEN_A })
      const result = await push.notify('run_completed')
      expect(result).toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 1, skipped: 0 })
      expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    }
    expect(sent.map((request) => request.path)).toEqual([
      `/3/device/${TOKEN_A.toLowerCase()}`,
      `/3/device/${TOKEN_A.toLowerCase()}`,
      `/3/device/${TOKEN_A.toLowerCase()}`
    ])
    const accepted = await push.notify('run_completed')
    expect(accepted).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(sent.at(-1)?.path).toBe(`/3/device/${TOKEN_C.toLowerCase()}`)
  })

  it('keeps a same-millisecond re-registration of the rejected token during send', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({
      now: () => 1_700_000_000_000,
      transport: {
        async send(request) {
          sent.push(request)
          if (sent.length === 1) {
            push.revoke(PEER_A)
            push.register(PEER_A, { token: TOKEN_A })
            return { status: 410, reason: 'Unregistered' }
          }
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    const result = await push.notify('attention')
    expect(result).toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 1, skipped: 0 })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    expect(await push.notify('attention')).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(sent).toHaveLength(2)
  })

  it('keeps a token re-registered to another peer while the rejected send is in flight', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({
      transport: {
        async send(request) {
          sent.push(request)
          if (request.path === `/3/device/${TOKEN_A.toLowerCase()}`) {
            push.register(PEER_B, { token: TOKEN_A })
            return { status: 410, reason: 'Unregistered' }
          }
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    const result = await push.notify('attention')
    expect(result).toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 1, skipped: 0 })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: true })
  })

  it('keeps explicit revocation effective while a send is in flight', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({
      transport: {
        async send(request) {
          sent.push(request)
          push.revoke(PEER_A)
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    const result = await push.notify('attention')
    expect(result).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })
    expect(sent).toHaveLength(1)
  })

  it('does not claim acceptance when the signing identity is unusable', async () => {
    writeConfig()
    writePrivate(keyPath, 'broken')
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([], sent) })
    writePrivate(keyPath, privateKeyPem)
    push.register(PEER_A, { token: TOKEN_A })
    writePrivate(keyPath, 'broken')
    const result = await push.notify('attention')
    expect(result).toMatchObject({ status: 'failed', accepted: 0, failed: 0, reason: 'identity_unavailable' })
    expect(sent).toEqual([])
  })

  it('refreshes cached provider JWTs after the configured lifetime', () => {
    let now = 1_700_000_000_000
    const signer = new FleetPushApnsSigner({
      teamId: 'TEAMID1234',
      keyId: 'KEYID12345',
      privateKeyPem,
      now: () => now,
      ttlMs: 60_000
    })
    const first = signer.authorization()
    expect(signer.authorization()).toBe(first)
    now += 61_000
    const second = signer.authorization()
    expect(second).not.toBe(first)
    const iat = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).iat
    expect(iat(second.slice('bearer '.length))).toBe(iat(first.slice('bearer '.length)) + 61)
  })

  it('rechecks revocation and the current binding snapshot immediately before each send', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    let allowed = true
    const push = service({
      authorizes: () => allowed,
      transport: {
        async send(request) {
          sent.push(request)
          allowed = false
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    push.register(PEER_B, { token: TOKEN_B })
    const result = await push.notify('attention')
    expect(result).toEqual({ status: 'accepted', accepted: 1, failed: 0, rejected: 0, skipped: 1 })
    expect(sent).toHaveLength(1)
    expect(push.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: false })
  })

  it('skips snapshots revoked or replaced while the signing key is being read', async () => {
    writeConfig({ identity: { kind: 'keychain', service: 'svc', account: 'acct' } })
    const sent: FleetPushApnsRequest[] = []
    let mutate: (() => void) | undefined
    const push = createFleetPush({
      stateDirectory: directory,
      configPath,
      authorizesDevice: () => true,
      transport: fakeTransport([], sent),
      readKeychainSecret: async () => {
        mutate?.()
        mutate = undefined
        return privateKeyPem
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    mutate = () => { push.revoke(PEER_A) }
    expect(await push.notify('attention')).toEqual({ status: 'no_devices', accepted: 0, failed: 0, rejected: 0, skipped: 1 })
    expect(sent).toEqual([])
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: false })

    push.register(PEER_A, { token: TOKEN_A })
    mutate = () => { push.register(PEER_A, { token: TOKEN_B }) }
    expect(await push.notify('attention')).toEqual({ status: 'no_devices', accepted: 0, failed: 0, rejected: 0, skipped: 1 })
    expect(sent).toEqual([])
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
    expect(await push.notify('attention')).toMatchObject({ status: 'accepted', accepted: 1 })
    expect(sent.at(-1)?.path).toBe(`/3/device/${TOKEN_B.toLowerCase()}`)
  })

  it('skips a binding changed while an earlier send in the same batch is in flight', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    let mutated = false
    const push = service({
      transport: {
        async send(request) {
          sent.push(request)
          if (!mutated && request.path === `/3/device/${TOKEN_A.toLowerCase()}`) {
            mutated = true
            push.register(PEER_B, { token: TOKEN_C })
          }
          return { status: 200 }
        }
      }
    })
    push.register(PEER_A, { token: TOKEN_A })
    push.register(PEER_B, { token: TOKEN_B })
    const first = await push.notify('attention')
    expect(first).toEqual({ status: 'accepted', accepted: 1, failed: 0, rejected: 0, skipped: 1 })
    expect(sent.map((request) => request.path)).toEqual([`/3/device/${TOKEN_A.toLowerCase()}`])
    const second = await push.notify('attention')
    expect(second).toMatchObject({ status: 'accepted', accepted: 2 })
    expect(sent.slice(1).map((request) => request.path).sort()).toEqual([
      `/3/device/${TOKEN_A.toLowerCase()}`,
      `/3/device/${TOKEN_C.toLowerCase()}`
    ])

    const revokedSent: FleetPushApnsRequest[] = []
    const revokedPush = service({
      transport: {
        async send(request) {
          revokedSent.push(request)
          if (request.path === `/3/device/${TOKEN_A.toLowerCase()}`) revokedPush.revoke(PEER_B)
          return { status: 200 }
        }
      }
    })
    revokedPush.register(PEER_A, { token: TOKEN_A })
    revokedPush.register(PEER_B, { token: TOKEN_B })
    expect(await revokedPush.notify('attention'))
      .toEqual({ status: 'accepted', accepted: 1, failed: 0, rejected: 0, skipped: 1 })
    expect(revokedSent.map((request) => request.path)).toEqual([`/3/device/${TOKEN_A.toLowerCase()}`])
    expect(revokedPush.registrationStatus(PEER_B)).toEqual({ enabled: true, registered: false })
  })

  it('does not send after a keychain read resolves late or past the notify deadline', async () => {
    writeConfig({ identity: { kind: 'keychain', service: 'svc', account: 'acct' } })
    const sent: FleetPushApnsRequest[] = []
    let resolveKey: ((pem: string) => void) | undefined
    const push = createFleetPush({
      stateDirectory: directory,
      configPath,
      authorizesDevice: () => true,
      transport: fakeTransport([], sent),
      readKeychainSecret: () => new Promise<string>((resolve) => { resolveKey = resolve })
    })
    push.register(PEER_A, { token: TOKEN_A })
    const controller = new AbortController()
    const pending = push.notify('attention', { signal: controller.signal })
    expect(resolveKey).toBeDefined()
    controller.abort()
    expect(await pending).toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'aborted' })
    resolveKey?.(privateKeyPem)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sent).toEqual([])

    const sentOnDeadline: FleetPushApnsRequest[] = []
    const deadlinePush = createFleetPush({
      stateDirectory: directory,
      configPath,
      authorizesDevice: () => true,
      transport: fakeTransport([], sentOnDeadline),
      notifyBudgetMs: 20,
      readKeychainSecret: () => new Promise<string>(() => { /* never settles */ })
    })
    deadlinePush.register(PEER_A, { token: TOKEN_A })
    const started = Date.now()
    expect(await deadlinePush.notify('attention'))
      .toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'aborted' })
    expect(Date.now() - started).toBeLessThan(500)
    expect(sentOnDeadline).toEqual([])
  })

  it('stops starting sends after abort or an expired deadline even when a transport ignores the signal', async () => {
    writeConfig()
    const peers = Array.from({ length: 6 }, (_, index) => index.toString(16).padStart(2, '0').repeat(32))
    const tokens = Array.from({ length: 6 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32))
    const sent: FleetPushApnsRequest[] = []
    const signals: AbortSignal[] = []
    const push = service({
      transport: {
        send(request, options) {
          sent.push(request)
          if (options?.signal) signals.push(options.signal)
          return new Promise(() => { /* ignores abort */ })
        }
      }
    })
    peers.forEach((peer, index) => push.register(peer, { token: tokens[index] }))
    const controller = new AbortController()
    const pending = push.notify('attention', { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sent).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
    controller.abort()
    expect(await pending).toEqual({ status: 'failed', accepted: 0, failed: 6, rejected: 0, skipped: 0 })
    expect(sent).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
    expect(signals.every((signal) => signal.aborted)).toBe(true)

    const sentAfterDeadline: FleetPushApnsRequest[] = []
    const expiredPush = service({
      transport: {
        send(request) {
          sentAfterDeadline.push(request)
          return new Promise(() => { /* ignores abort */ })
        }
      }
    })
    peers.forEach((peer, index) => expiredPush.register(peer, { token: tokens[index] }))
    expect(await expiredPush.notify('attention', { deadlineAt: Date.now() - 1 }))
      .toEqual({ status: 'failed', accepted: 0, failed: 0, rejected: 0, skipped: 0, reason: 'aborted' })
    expect(sentAfterDeadline).toEqual([])
  })

  it('rejects an unknown push kind without touching bindings or transports', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    const push = service({ transport: fakeTransport([], sent) })
    push.register(PEER_A, { token: TOKEN_A })
    const result = await push.notify('anything' as never)
    expect(result).toMatchObject({ status: 'failed', accepted: 0, failed: 0, reason: 'invalid_kind' })
    expect(sent).toEqual([])
    expect(push.registrationStatus(PEER_A)).toEqual({ enabled: true, registered: true })
  })

  it('bounds concurrent APNs sends and the total notify budget without retrying', async () => {
    writeConfig()
    const peers = Array.from({ length: 6 }, (_, index) => index.toString(16).padStart(2, '0').repeat(32))
    const tokens = Array.from({ length: 6 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32))
    let active = 0
    let peak = 0
    const peakPush = service({
      transport: {
        async send() {
          active++
          peak = Math.max(peak, active)
          await new Promise((resolve) => setTimeout(resolve, 10))
          active--
          return { status: 200 }
        }
      }
    })
    peers.forEach((peer, index) => peakPush.register(peer, { token: tokens[index] }))
    expect(await peakPush.notify('attention')).toMatchObject({ status: 'accepted', accepted: 6 })
    expect(peak).toBeLessThanOrEqual(FLEET_PUSH_NOTIFY_CONCURRENCY)

    const timedOut: FleetPushApnsRequest[] = []
    const timedOutSignals: AbortSignal[] = []
    const hanging = service({
      notifyBudgetMs: 30,
      transport: {
        send(request, options) {
          timedOut.push(request)
          if (options?.signal) timedOutSignals.push(options.signal)
          return new Promise<FleetPushApnsResponse>(() => { /* never settles */ })
        }
      }
    })
    peers.forEach((peer, index) => hanging.register(peer, { token: tokens[index] }))
    const started = Date.now()
    const result = await hanging.notify('attention')
    expect(Date.now() - started).toBeLessThan(500)
    expect(result).toEqual({ status: 'failed', accepted: 0, failed: 6, rejected: 0, skipped: 0 })
    expect(timedOut).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
    expect(timedOutSignals.every((signal) => signal.aborted)).toBe(true)
  })

  it('does not start another batch when the deadline timer fires before Date.now reaches the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      writeConfig()
      const peers = Array.from({ length: 6 }, (_, index) => index.toString(16).padStart(2, '0').repeat(32))
      const tokens = Array.from({ length: 6 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32))
      const timedOut: FleetPushApnsRequest[] = []
      const timedOutSignals: AbortSignal[] = []
      const hanging = service({
        notifyBudgetMs: 30,
        transport: {
          send(request, options) {
            timedOut.push(request)
            if (options?.signal) timedOutSignals.push(options.signal)
            return new Promise<FleetPushApnsResponse>(() => { /* never settles */ })
          }
        }
      })
      peers.forEach((peer, index) => hanging.register(peer, { token: tokens[index] }))
      const pending = hanging.notify('attention')
      await vi.advanceTimersByTimeAsync(0)
      expect(timedOut).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
      // A coarse OS timer can fire a tick before the wall clock reaches the deadline.
      dateNow.mockReturnValue(1_000_029)
      await vi.advanceTimersByTimeAsync(31)
      await expect(pending).resolves.toEqual({ status: 'failed', accepted: 0, failed: 6, rejected: 0, skipped: 0 })
      expect(timedOut).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
      expect(timedOutSignals.every((signal) => signal.aborted)).toBe(true)
    } finally {
      dateNow.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not start another batch when the clock crosses the deadline before the timer runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      writeConfig()
      const peers = Array.from({ length: 6 }, (_, index) => index.toString(16).padStart(2, '0').repeat(32))
      const tokens = Array.from({ length: 6 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32))
      const sent: FleetPushApnsRequest[] = []
      const resolvers: Array<() => void> = []
      const push = service({
        notifyBudgetMs: 30,
        transport: {
          send(request) {
            sent.push(request)
            if (sent.length > FLEET_PUSH_NOTIFY_CONCURRENCY) return Promise.resolve({ status: 200 })
            return new Promise<FleetPushApnsResponse>((resolve) => {
              resolvers.push(() => resolve({ status: 200 }))
            })
          }
        }
      })
      peers.forEach((peer, index) => push.register(peer, { token: tokens[index] }))
      const pending = push.notify('attention')
      await vi.advanceTimersByTimeAsync(0)
      expect(sent).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
      // Wall time reaches the deadline while the deadline timer is still queued.
      dateNow.mockReturnValue(1_000_030)
      for (const resolve of resolvers) resolve()
      await expect(pending).resolves.toEqual({ status: 'partial', accepted: 4, failed: 2, rejected: 0, skipped: 0 })
      expect(sent).toHaveLength(FLEET_PUSH_NOTIFY_CONCURRENCY)
    } finally {
      dateNow.mockRestore()
      vi.useRealTimers()
    }
  })

  it('checks the deadline after signing before starting a send', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    let signing = false
    try {
      writeConfig()
      const sent: FleetPushApnsRequest[] = []
      const push = service({
        notifyBudgetMs: 30,
        now: () => {
          if (signing) {
            dateNow.mockReturnValue(1_000_030)
            return 1_000_030
          }
          return 1_000_000
        },
        transport: {
          async send(request) {
            sent.push(request)
            return { status: 200 }
          }
        }
      })
      push.register(PEER_A, { token: TOKEN_A })
      signing = true
      await expect(push.notify('attention')).resolves.toEqual({ status: 'failed', accepted: 0, failed: 1, rejected: 0, skipped: 0 })
      expect(sent).toEqual([])
    } finally {
      dateNow.mockRestore()
      vi.useRealTimers()
    }
  })

  it('destroys a stalled HTTP/2 session on timeout or caller abort instead of leaving it open', async () => {
    const timeoutEvents: string[] = []
    const timeoutTransport = new Http2FleetPushApnsTransport({
      timeoutMs: 20,
      connect: () => fakeApnsSession(timeoutEvents)
    })
    const request: FleetPushApnsRequest = {
      host: 'api.sandbox.push.apple.com',
      path: `/3/device/${TOKEN_A.toLowerCase()}`,
      headers: { ':method': 'POST', ':path': `/3/device/${TOKEN_A.toLowerCase()}` },
      body: '{}'
    }
    await expect(timeoutTransport.send(request)).rejects.toThrow('apns_timeout')
    expect(timeoutEvents).toEqual(['destroy'])

    const abortEvents: string[] = []
    const abortTransport = new Http2FleetPushApnsTransport({
      timeoutMs: 10_000,
      connect: () => fakeApnsSession(abortEvents)
    })
    const controller = new AbortController()
    const pending = abortTransport.send(request, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow('apns_aborted')
    expect(abortEvents).toEqual(['destroy'])
  })
})

describe('fleet push authenticated remote route', () => {
  it('validates the narrow envelope and maps errors to bounded codes', () => {
    const calls: Array<{ peer: string; input: unknown }> = []
    const route = createFleetPushRemoteRoute({
      registrationStatus: () => ({ enabled: true, registered: false }),
      register: (peer, input) => { calls.push({ peer, input }); return { enabled: true, registered: true } },
      revoke: () => { throw new FleetPushError('fleet_push_disabled') }
    })
    expect(route.op).toBe('fleetPush')
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'status' })).toEqual({ fleetPush: { enabled: true, registered: false } })
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'register', token: TOKEN_A, platform: 'ios' }))
      .toEqual({ fleetPush: { enabled: true, registered: true } })
    expect(calls).toEqual([{ peer: PEER_A, input: { token: TOKEN_A, platform: 'ios' } }])
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'status', extra: true })).toEqual({ error: 'invalid_request' })
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'register', token: 5 })).toEqual({ error: 'invalid_request' })
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'revoke' })).toEqual({ error: 'fleet_push_disabled' })
    expect(route.handle(PEER_A, { op: 'fleetPush', method: 'other' })).toEqual({ error: 'invalid_request' })
  })

  it('registers, queries and revokes over the real authenticated mTLS host route', async () => {
    writeConfig()
    const sent: FleetPushApnsRequest[] = []
    let active: RemoteHostService | undefined
    const push = service({
      authorizes: (peer) => active?.authority.authorizesCertificate(peer, 'network') === true,
      transport: fakeTransport([], sent)
    })
    await withPairedHost(async (host) => {
      active = host.service
      const register = await requestOn(host.lanes, 'control', 'push-register', {
        endpoint: host.endpoint,
        request: { op: 'fleetPush', method: 'register', token: TOKEN_A, platform: 'ios' },
        replayable: true
      })
      expect(register).toEqual({ fleetPush: { enabled: true, registered: true } })

      const status = await requestOn(host.lanes, 'control', 'push-status', {
        endpoint: host.endpoint,
        request: { op: 'fleetPush', method: 'status' },
        replayable: true
      })
      expect(status).toEqual({ fleetPush: { enabled: true, registered: true } })

      const accepted = await push.notify('attention')
      expect(accepted).toMatchObject({ status: 'accepted', accepted: 1 })
      expect(accepted).not.toHaveProperty('delivered')
      expect(sent).toHaveLength(1)

      await host.service.revokeDevice(host.deviceId)
      const afterRevoke = await requestOn(host.lanes, 'control', 'push-after-revoke', {
        endpoint: host.endpoint,
        request: { op: 'fleetPush', method: 'status' },
        replayable: true
      })
      expect(afterRevoke).toEqual({ error: 'device_not_authorized' })
      const afterNotify = await push.notify('attention')
      expect(afterNotify).toMatchObject({ status: 'no_devices', accepted: 0, skipped: 0 })
      expect(sent).toHaveLength(1)
    }, {
      remoteRoutes: [push.remoteRoute],
      onPeerRevoked: (peer) => push.revokePeer(peer)
    })
  })
})
