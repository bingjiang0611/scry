import { execFile } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { FleetPushDisabledReason, FleetPushEnvironment } from './fleet-push-types'

export const FLEET_PUSH_CONFIG_FILE = 'fleet-push.json'
const MAX_CONFIG_BYTES = 16 * 1024
const MAX_IDENTITY_BYTES = 64 * 1024
const PEM_PRIVATE_KEY_HEADER = '-----BEGIN PRIVATE KEY-----'
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{1,127}$/
const APPLE_ID = /^[A-Z0-9]{10}$/
const KEYCHAIN_FIELD = /^[^\u0000-\u001f]{1,256}$/

export type FleetPushIdentityReference =
  | { kind: 'file'; path: string }
  | { kind: 'keychain'; service: string; account: string }

export interface FleetPushConfig {
  bundleId: string
  teamId: string
  keyId: string
  environment: FleetPushEnvironment
  identity: FleetPushIdentityReference
}

export type FleetPushConfigLoad =
  | { enabled: true; config: FleetPushConfig }
  | { enabled: false; reason: FleetPushDisabledReason }

export interface FleetPushConfigLoadOptions {
  configPath: string
  platform?: NodeJS.Platform
  keychainAvailable?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function safeFileStat(path: string): 'ok' | 'missing' | 'unsafe' {
  let stat: ReturnType<typeof lstatSync>
  try { stat = lstatSync(path) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe'
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return 'unsafe'
  if ((stat.mode & 0o077) !== 0 || (stat.mode & 0o400) === 0) return 'unsafe'
  return 'ok'
}

export function parseFleetPushConfig(raw: unknown): FleetPushConfig | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['version', 'bundleId', 'teamId', 'keyId', 'environment', 'identity'])) return null
  if (raw.version !== 1) return null
  if (typeof raw.bundleId !== 'string' || !BUNDLE_ID.test(raw.bundleId)) return null
  if (typeof raw.teamId !== 'string' || !APPLE_ID.test(raw.teamId)) return null
  if (typeof raw.keyId !== 'string' || !APPLE_ID.test(raw.keyId)) return null
  if (raw.environment !== 'production' && raw.environment !== 'sandbox') return null
  if (!isRecord(raw.identity)) return null
  let identity: FleetPushIdentityReference
  if (raw.identity.kind === 'file') {
    if (!hasOnlyKeys(raw.identity, ['kind', 'path'])) return null
    const path = raw.identity.path
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || path.includes('\0') || !isAbsolute(path)) return null
    identity = { kind: 'file', path }
  } else if (raw.identity.kind === 'keychain') {
    if (!hasOnlyKeys(raw.identity, ['kind', 'service', 'account'])) return null
    const { service, account } = raw.identity
    if (typeof service !== 'string' || !KEYCHAIN_FIELD.test(service) ||
        typeof account !== 'string' || !KEYCHAIN_FIELD.test(account)) return null
    identity = { kind: 'keychain', service, account }
  } else {
    return null
  }
  return {
    bundleId: raw.bundleId,
    teamId: raw.teamId,
    keyId: raw.keyId,
    environment: raw.environment,
    identity
  }
}

// An absent config is an explicit disabled state. An invalid or unreadable
// admin config is also disabled, never a half-configured sender.
export function loadFleetPushConfig(options: FleetPushConfigLoadOptions): FleetPushConfigLoad {
  const stat = safeFileStat(options.configPath)
  if (stat === 'missing') return { enabled: false, reason: 'not_configured' }
  if (stat === 'unsafe') return { enabled: false, reason: 'invalid_config' }
  let text: string
  try {
    const size = lstatSync(options.configPath).size
    if (size > MAX_CONFIG_BYTES) return { enabled: false, reason: 'invalid_config' }
    text = readFileSync(options.configPath, 'utf8')
  } catch {
    return { enabled: false, reason: 'invalid_config' }
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { enabled: false, reason: 'invalid_config' } }
  const config = parseFleetPushConfig(parsed)
  if (!config) return { enabled: false, reason: 'invalid_config' }
  const platform = options.platform ?? process.platform
  if (config.identity.kind === 'file') {
    if (safeFileStat(config.identity.path) !== 'ok') return { enabled: false, reason: 'identity_unavailable' }
  } else {
    const keychainAvailable = options.keychainAvailable ?? platform === 'darwin'
    if (!keychainAvailable) return { enabled: false, reason: 'keychain_unavailable' }
  }
  return { enabled: true, config }
}

export function validatePrivateKeyPem(pem: string): void {
  if (pem.length === 0 || pem.length > MAX_IDENTITY_BYTES || !pem.startsWith(PEM_PRIVATE_KEY_HEADER)) {
    throw new Error('identity_unavailable')
  }
}

function defaultReadKeychainSecret(service: string, account: string, signal?: AbortSignal): Promise<string> {
  if (process.platform !== 'darwin') return Promise.reject(new Error('keychain_unavailable'))
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
      timeout: 5_000,
      maxBuffer: MAX_IDENTITY_BYTES,
      encoding: 'utf8',
      ...(signal ? { signal } : {})
    }, (error, stdout) => {
      if (error) { reject(new Error('identity_unavailable')); return }
      resolve(stdout)
    })
  })
}

export interface FleetPushIdentityDependencies {
  readKeychainSecret?: (service: string, account: string, signal?: AbortSignal) => Promise<string>
  signal?: AbortSignal
}

// Read the private signing key only when a send needs it. The key never enters
// logs, status objects, persisted bindings or error messages.
export async function readFleetPushSigningKey(
  config: FleetPushConfig,
  deps: FleetPushIdentityDependencies = {}
): Promise<string> {
  if (deps.signal?.aborted) throw new Error('identity_unavailable')
  let pem: string
  if (config.identity.kind === 'file') {
    if (safeFileStat(config.identity.path) !== 'ok') throw new Error('identity_unavailable')
    try {
      if (lstatSync(config.identity.path).size > MAX_IDENTITY_BYTES) throw new Error('identity_unavailable')
      pem = readFileSync(config.identity.path, 'utf8')
    } catch {
      throw new Error('identity_unavailable')
    }
  } else {
    const reader = deps.readKeychainSecret ?? defaultReadKeychainSecret
    try { pem = await reader(config.identity.service, config.identity.account, deps.signal) }
    catch { throw new Error('identity_unavailable') }
  }
  validatePrivateKeyPem(pem)
  return pem
}
