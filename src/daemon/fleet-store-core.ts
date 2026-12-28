import { createHash, randomUUID } from 'node:crypto'
import type { AgentPermissionMode } from '../shared/runtime-types'
import type { FleetOrigin } from '../shared/fleet'
import { ensureFleetStoreSchema, type FleetDatabase } from './fleet-store-schema'
import {
  FLEET_DEFAULT_GROUP_ID,
  FleetStoreError,
  type FleetAuditEntry,
  type FleetAuditInput,
  type FleetStoreOptions,
  type FleetSyncChange
} from './fleet-store-types'

export interface FleetStoreCore {
  readonly db: FleetDatabase
  readonly localId: string
  readonly defaultGroupId: string
  now(): number
  tx<T>(operation: () => T): T
  getMeta(key: string): string | null
  setMeta(key: string, value: string): void
  nextLocalChangeId(): string
  appendChange(change: FleetSyncChange): void
  audit(input: FleetAuditInput): void
}

export function fleetOccurrenceId(scheduleId: string, scheduledFor: number): string {
  const digest = createHash('sha256').update(`${scheduleId}\0${String(scheduledFor)}`).digest('hex')
  return `occ_${digest.slice(0, 32)}`
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function json(value: unknown): string {
  return JSON.stringify(value)
}

export function encodeCursor(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined
  if (cursor.length === 0 || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
  }
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
  if (decoded.length === 0 || decoded.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
  }
  return decoded
}

export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return value === 'default' || value === 'auto_accept_edits' || value === 'auto_review' || value === 'full_access'
}

export function originMachineId(origin: FleetOrigin, localId: string): string {
  switch (origin.kind) {
    case 'user':
      return origin.machineId ?? localId
    case 'agent':
      return localId
    case 'schedule':
      return localId
  }
}

export function createFleetStoreCore(
  db: FleetDatabase,
  localId: string,
  options: FleetStoreOptions = {}
): FleetStoreCore {
  if (typeof localId !== 'string' || localId.length === 0 || localId.length > 128 || localId.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_local_id')
  }
  const clock = options.clock ?? Date.now
  const defaultGroupId = options.defaultGroupId ?? FLEET_DEFAULT_GROUP_ID
  let savepoint = 0
  ensureFleetStoreSchema(db)
  const tx = <T>(operation: () => T): T => {
    const name = `fleet_sp_${String(++savepoint)}`
    db.exec(`SAVEPOINT ${name}`)
    try {
      const result = operation()
      db.exec(`RELEASE SAVEPOINT ${name}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
        db.exec(`RELEASE SAVEPOINT ${name}`)
      } catch { /* preserve the original failure */ }
      throw error
    }
  }
  const getMeta = (key: string): string | null => {
    const row = db.prepare('SELECT value FROM fleet_meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }
  const setMeta = (key: string, value: string): void => {
    db.prepare('INSERT INTO fleet_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }
  const ensureEpoch = (): string => {
    const existing = getMeta('sync_epoch')
    if (existing !== null && existing.length > 0) return existing
    const epoch = randomUUID()
    setMeta('sync_epoch', epoch)
    return epoch
  }
  tx(() => {
    ensureEpoch()
    if (getMeta('local_change_seq') === null) setMeta('local_change_seq', '0')
    db.prepare(
      `INSERT OR IGNORE INTO fleet_group (group_id, label, revision, created_at, updated_at, origin_json)
       VALUES (?, ?, 1, ?, ?, ?)`
    ).run(defaultGroupId, defaultGroupId, clock(), clock(), json({ kind: 'user', surface: 'desktop', machineId: localId }))
    db.prepare(
      `INSERT OR IGNORE INTO fleet_group_member
       (group_id, machine_id, authorized, updated_at, updated_by_machine, origin_json)
       VALUES (?, ?, 1, ?, ?, ?)`
    ).run(defaultGroupId, localId, clock(), localId, json({ kind: 'user', surface: 'desktop', machineId: localId }))
  })
  const nextLocalChangeId = (): string => {
    const current = Number(getMeta('local_change_seq') ?? '0')
    const next = Number.isSafeInteger(current) && current >= 0 ? current + 1 : 1
    setMeta('local_change_seq', String(next))
    return `${localId}:${String(next)}`
  }
  const appendChange = (change: FleetSyncChange): void => {
    db.prepare(
      `INSERT OR IGNORE INTO fleet_change (change_id, entity_kind, entity_id, group_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      change.changeId,
      change.entity,
      change.entity === 'schedule' ? change.record.id : change.record.id,
      change.groupId,
      json(change),
      clock()
    )
  }
  const audit = (input: FleetAuditInput): void => {
    db.prepare(
      `INSERT INTO fleet_audit (ts, actor_machine_id, actor_origin_json, action, entity_kind, entity_id, group_id, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      clock(),
      localId,
      input.origin ? json(input.origin) : null,
      input.action,
      input.entityKind,
      input.entityId,
      input.groupId ?? null,
      input.detail ? json(input.detail) : null
    )
  }
  return {
    db,
    localId,
    defaultGroupId,
    now: () => clock(),
    tx,
    getMeta,
    setMeta,
    nextLocalChangeId,
    appendChange,
    audit
  }
}

export function auditEntryFromRow(row: Record<string, unknown>): FleetAuditEntry {
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    actorMachineId: String(row.actor_machine_id),
    action: String(row.action),
    entityKind: String(row.entity_kind) as FleetAuditEntry['entityKind'],
    entityId: String(row.entity_id),
    groupId: row.group_id === null ? null : String(row.group_id),
    origin: row.actor_origin_json === null ? null : parseJson<FleetOrigin | null>(row.actor_origin_json, null),
    detail: row.detail_json === null ? null : parseJson<Record<string, unknown> | null>(row.detail_json, null)
  }
}
