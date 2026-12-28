import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FleetPushError, type FleetPushEnvironment } from './fleet-push-types'

export const FLEET_PUSH_BINDINGS_FILE = 'fleet-push-bindings.json'
const MAX_BINDINGS = 128
const HASH = /^[0-9a-f]{64}$/
const APNS_TOKEN = /^(?:[0-9a-f]{2}){16,128}$/
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{1,127}$/

export interface FleetPushBinding {
  certificateSHA256: string
  token: string
  environment: FleetPushEnvironment
  bundleId: string
  updatedAt: number
}

interface PersistedFleetPushBindings {
  version: 1
  bindings: FleetPushBinding[]
}

export function normalizeApnsDeviceToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return APNS_TOKEN.test(normalized) ? normalized : null
}

function isBinding(value: unknown): value is FleetPushBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const binding = value as Record<string, unknown>
  return Object.keys(binding).every((key) =>
    ['certificateSHA256', 'token', 'environment', 'bundleId', 'updatedAt'].includes(key)) &&
    typeof binding.certificateSHA256 === 'string' && HASH.test(binding.certificateSHA256) &&
    typeof binding.token === 'string' && APNS_TOKEN.test(binding.token) &&
    (binding.environment === 'production' || binding.environment === 'sandbox') &&
    typeof binding.bundleId === 'string' && BUNDLE_ID.test(binding.bundleId) &&
    typeof binding.updatedAt === 'number' && Number.isSafeInteger(binding.updatedAt) && binding.updatedAt >= 0
}

function sameBinding(a: FleetPushBinding, b: FleetPushBinding): boolean {
  return a.certificateSHA256 === b.certificateSHA256 &&
    a.token === b.token &&
    a.environment === b.environment &&
    a.bundleId === b.bundleId &&
    a.updatedAt === b.updatedAt
}

export class FleetPushBindingStore {
  readonly filePath: string
  readonly #directory: string
  #lastUpdatedAt = 0

  constructor(directory: string) {
    this.#directory = directory
    this.filePath = join(directory, FLEET_PUSH_BINDINGS_FILE)
  }

  read(): FleetPushBinding[] {
    let stat: ReturnType<typeof lstatSync>
    try { stat = lstatSync(this.filePath) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new FleetPushError('fleet_push_store_failed')
    }
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (stat.mode & 0o400) === 0) {
      throw new FleetPushError('fleet_push_store_failed')
    }
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) } catch { throw new FleetPushError('fleet_push_store_failed') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new FleetPushError('fleet_push_store_failed')
    const value = parsed as Record<string, unknown>
    if (Object.keys(value).some((key) => key !== 'version' && key !== 'bindings') || value.version !== 1 ||
        !Array.isArray(value.bindings) || value.bindings.length > MAX_BINDINGS || !value.bindings.every(isBinding)) {
      throw new FleetPushError('fleet_push_store_failed')
    }
    const seen = new Set<string>()
    for (const binding of value.bindings) {
      if (seen.has(binding.certificateSHA256)) throw new FleetPushError('fleet_push_store_failed')
      seen.add(binding.certificateSHA256)
    }
    return value.bindings.map((binding) => ({ ...binding }))
  }

  get(certificateSHA256: string): FleetPushBinding | undefined {
    if (!HASH.test(certificateSHA256)) return undefined
    return this.read().find((binding) => binding.certificateSHA256 === certificateSHA256)
  }

  // True only while the stored binding still matches the snapshot a send was
  // planned from; a revoke or re-registration (new token/config) invalidates it.
  isCurrent(binding: FleetPushBinding): boolean {
    const current = this.read().find((existing) => existing.certificateSHA256 === binding.certificateSHA256)
    return current !== undefined && sameBinding(current, binding)
  }

  upsert(binding: FleetPushBinding): void {
    if (!isBinding(binding)) throw new FleetPushError('invalid_push_token')
    const current = this.read()
    const latest = current.reduce((max, existing) => Math.max(max, existing.updatedAt), this.#lastUpdatedAt)
    // Every registration gets a strictly newer stamp, even in the same millisecond
    // or right after revoke, so an in-flight rejection cannot CAS-remove it.
    const updatedAt = binding.updatedAt > latest ? binding.updatedAt : latest + 1
    const stored: FleetPushBinding = { ...binding, updatedAt }
    const kept = current.filter((existing) =>
      existing.certificateSHA256 !== binding.certificateSHA256 && existing.token !== binding.token)
    if (kept.length >= MAX_BINDINGS) throw new FleetPushError('binding_capacity_exceeded')
    this.#write([...kept, stored])
    this.#lastUpdatedAt = updatedAt
  }

  remove(certificateSHA256: string): boolean {
    if (!HASH.test(certificateSHA256)) return false
    const current = this.read()
    const kept = current.filter((binding) => binding.certificateSHA256 !== certificateSHA256)
    if (kept.length === current.length) return false
    this.#write(kept)
    return true
  }

  // Compare-and-swap cleanup: remove a binding only when it still matches the
  // snapshot a caller observed, so a concurrent re-registration survives.
  removeUnchanged(snapshots: Iterable<FleetPushBinding>): void {
    const targets = new Map<string, FleetPushBinding>()
    for (const snapshot of snapshots) targets.set(snapshot.certificateSHA256, snapshot)
    if (targets.size === 0) return
    const current = this.read()
    const kept = current.filter((binding) => {
      const target = targets.get(binding.certificateSHA256)
      return target === undefined || !sameBinding(binding, target)
    })
    if (kept.length !== current.length) this.#write(kept)
  }

  #write(bindings: FleetPushBinding[]): void {
    const state: PersistedFleetPushBindings = { version: 1, bindings }
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 })
    chmodSync(this.#directory, 0o700)
    const temp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      renameSync(temp, this.filePath)
      chmodSync(this.filePath, 0o600)
    } catch (error) {
      rmSync(temp, { force: true })
      if (error instanceof FleetPushError) throw error
      throw new FleetPushError('fleet_push_store_failed')
    }
  }
}
