import { randomUUID } from 'node:crypto'
import {
  FLEET_MAX_NOTIFICATION_IDS,
  FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT,
  FLEET_NOTIFICATION_LIST_MAX_LIMIT,
  type FleetNotification,
  type FleetNotificationChannel,
  type FleetNotificationKind,
  type FleetNotificationSeverity
} from '../shared/fleet'
import { decodeCursor, encodeCursor, type FleetStoreCore } from './fleet-store-core'
import { readScheduleRow } from './fleet-store-plans'
import {
  FleetStoreError,
  type FleetNotificationCreateInput,
  type FleetNotificationPage,
  type FleetNotificationQuery,
  type FleetNotificationSyncRecord
} from './fleet-store-types'

const KINDS: readonly FleetNotificationKind[] = ['schedule_run', 'agent', 'system']
const SEVERITIES: readonly FleetNotificationSeverity[] = ['info', 'success', 'failure', 'warning']
const CHANNELS: readonly FleetNotificationChannel[] = ['desktop', 'iphone', 'center']

export type NotificationRow = Record<string, unknown>

function notificationFromRow(row: NotificationRow): FleetNotification {
  return {
    id: String(row.id),
    kind: String(row.kind) as FleetNotificationKind,
    severity: String(row.severity) as FleetNotificationSeverity,
    title: String(row.title),
    body: String(row.body),
    scheduleId: row.schedule_id === null || row.schedule_id === undefined ? null : String(row.schedule_id),
    runId: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    sessionKey: row.session_key === null || row.session_key === undefined ? null : String(row.session_key),
    channels: JSON.parse(String(row.channels_json)) as FleetNotificationChannel[],
    createdAt: Number(row.created_at),
    readAt: row.read_at === null || row.read_at === undefined ? null : Number(row.read_at)
  }
}

export function notificationSyncRecordFromRow(row: NotificationRow): FleetNotificationSyncRecord {
  return {
    ...notificationFromRow(row),
    groupId: String(row.group_id),
    updatedAt: Number(row.updated_at),
    sourceMachineId: String(row.source_machine_id),
    updatedByMachine: String(row.updated_by_machine)
  }
}

export function readNotificationRow(core: FleetStoreCore, notificationId: string): NotificationRow | undefined {
  return core.db.prepare('SELECT * FROM fleet_notification WHERE id = ?').get(notificationId) as NotificationRow | undefined
}

export function appendNotificationChange(core: FleetStoreCore, row: NotificationRow, changeId?: string): void {
  core.appendChange({
    changeId: changeId ?? core.nextLocalChangeId(),
    entity: 'notification',
    groupId: String(row.group_id),
    record: notificationSyncRecordFromRow(row)
  })
}

function nullableId(value: string | null | undefined, key: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', `invalid_${key}`)
  }
  return value
}

function notificationGroup(core: FleetStoreCore, input: FleetNotificationCreateInput): string {
  const scheduleId = nullableId(input.scheduleId, 'schedule_id')
  if (scheduleId !== null) {
    const schedule = readScheduleRow(core, scheduleId)
    if (schedule) return String(schedule.group_id)
  }
  return input.groupId ?? core.defaultGroupId
}

export function addNotification(
  core: FleetStoreCore,
  input: FleetNotificationCreateInput
): { notification: FleetNotification; created: boolean } {
  if (!KINDS.includes(input.kind)) throw new FleetStoreError('invalid_store_input', 'invalid_notification_kind')
  if (!SEVERITIES.includes(input.severity)) throw new FleetStoreError('invalid_store_input', 'invalid_notification_severity')
  if (typeof input.title !== 'string' || input.title.length === 0 || input.title.length > 500 || input.title.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_title')
  }
  if (typeof input.body !== 'string' || input.body.length > 32_768 || input.body.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_body')
  }
  if (!Array.isArray(input.channels) || input.channels.some((channel) => !CHANNELS.includes(channel))) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_channels')
  }
  if (new Set(input.channels).size !== input.channels.length) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_channels')
  }
  const id = input.id ?? randomUUID()
  if (typeof id !== 'string' || id.length === 0 || id.length > 128 || id.includes('\0')) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_id')
  }
  const createdAt = input.createdAt ?? core.now()
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_created_at')
  }
  return core.tx(() => {
    const existing = readNotificationRow(core, id)
    if (existing) return { notification: notificationFromRow(existing), created: false }
    const groupId = notificationGroup(core, input)
    const now = core.now()
    core.db.prepare(
      `INSERT INTO fleet_notification (
         id, kind, severity, title, body, schedule_id, run_id, session_key, channels_json,
         created_at, read_at, group_id, updated_at, source_machine_id, updated_by_machine
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      id,
      input.kind,
      input.severity,
      input.title,
      input.body,
      nullableId(input.scheduleId, 'schedule_id'),
      nullableId(input.runId, 'run_id'),
      nullableId(input.sessionKey, 'session_key'),
      JSON.stringify(input.channels),
      createdAt,
      groupId,
      now,
      core.localId,
      core.localId
    )
    const row = readNotificationRow(core, id) as NotificationRow
    appendNotificationChange(core, row)
    core.audit({
      action: 'notification.create',
      entityKind: 'notification',
      entityId: id,
      groupId,
      origin: input.origin ?? null,
      detail: { kind: input.kind, severity: input.severity, scheduleId: input.scheduleId ?? null }
    })
    return { notification: notificationFromRow(row), created: true }
  })
}

export function getNotification(core: FleetStoreCore, notificationId: string): FleetNotification | null {
  const row = readNotificationRow(core, notificationId)
  return row ? notificationFromRow(row) : null
}

export function listNotifications(core: FleetStoreCore, query: FleetNotificationQuery = {}): FleetNotificationPage {
  const limit = query.limit ?? FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FLEET_NOTIFICATION_LIST_MAX_LIMIT) {
    throw new FleetStoreError('invalid_store_input', 'invalid_limit')
  }
  const clauses: string[] = []
  const params: unknown[] = []
  if (query.unreadOnly === true) clauses.push('read_at IS NULL')
  if (query.since !== undefined) {
    clauses.push('created_at >= ?')
    params.push(query.since)
  }
  if (query.before !== undefined) {
    clauses.push('created_at <= ?')
    params.push(query.before)
  }
  const baseWhere = clauses.length === 0 ? '1 = 1' : clauses.join(' AND ')
  const totalRow = core.db.prepare(`SELECT COUNT(*) AS count FROM fleet_notification WHERE ${baseWhere}`).get(...params) as { count?: number }
  const unreadRow = core.db.prepare('SELECT COUNT(*) AS count FROM fleet_notification WHERE read_at IS NULL').get() as { count?: number }
  const pageParams = [...params]
  const cursor = decodeCursor(query.cursor)
  if (cursor !== undefined) {
    const separator = cursor.indexOf(':')
    const createdAt = Number(cursor.slice(0, separator))
    const id = cursor.slice(separator + 1)
    if (separator <= 0 || !Number.isSafeInteger(createdAt) || id.length === 0) {
      throw new FleetStoreError('invalid_store_input', 'invalid_cursor')
    }
    clauses.push('(created_at < ? OR (created_at = ? AND id > ?))')
    pageParams.push(createdAt, createdAt, id)
  }
  const pageWhere = clauses.length === 0 ? '1 = 1' : clauses.join(' AND ')
  const rows = core.db
    .prepare(`SELECT * FROM fleet_notification WHERE ${pageWhere} ORDER BY created_at DESC, id ASC LIMIT ?`)
    .all(...pageParams, limit + 1) as NotificationRow[]
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    notifications: page.map(notificationFromRow),
    nextCursor: rows.length > limit && last
      ? encodeCursor(`${String(last.created_at)}:${String(last.id)}`)
      : null,
    total: Number(totalRow?.count ?? 0),
    unread: Number(unreadRow?.count ?? 0)
  }
}

export function markNotificationsRead(
  core: FleetStoreCore,
  ids: string[],
  options: { readAt?: number } = {}
): FleetNotification[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > FLEET_MAX_NOTIFICATION_IDS) {
    throw new FleetStoreError('invalid_store_input', 'invalid_notification_ids')
  }
  if (new Set(ids).size !== ids.length) throw new FleetStoreError('invalid_store_input', 'invalid_notification_ids')
  const readAt = options.readAt ?? core.now()
  if (!Number.isSafeInteger(readAt) || readAt < 0) throw new FleetStoreError('invalid_store_input', 'invalid_read_at')
  return core.tx(() => {
    const now = core.now()
    const result: FleetNotification[] = []
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 128 || id.includes('\0')) {
        throw new FleetStoreError('invalid_store_input', 'invalid_notification_id')
      }
      const row = readNotificationRow(core, id)
      if (!row) continue
      if (row.read_at === null || row.read_at === undefined) {
        core.db.prepare('UPDATE fleet_notification SET read_at = ?, updated_at = ?, updated_by_machine = ? WHERE id = ?')
          .run(readAt, now, core.localId, id)
        const updated = readNotificationRow(core, id) as NotificationRow
        appendNotificationChange(core, updated)
        core.audit({
          action: 'notification.read',
          entityKind: 'notification',
          entityId: id,
          groupId: String(updated.group_id),
          detail: { readAt }
        })
        result.push(notificationFromRow(updated))
      } else {
        result.push(notificationFromRow(row))
      }
    }
    return result
  })
}

export function unreadNotificationCount(core: FleetStoreCore): number {
  const row = core.db.prepare('SELECT COUNT(*) AS count FROM fleet_notification WHERE read_at IS NULL').get() as { count?: number }
  return Number(row?.count ?? 0)
}

function earliestReadAt(left: number | null, right: number | null): number | null {
  if (left === null) return right
  if (right === null) return left
  return Math.min(left, right)
}

export function applyNotificationSyncRecord(
  core: FleetStoreCore,
  record: FleetNotificationSyncRecord
): 'applied' | 'stale' | 'deduped' | 'blocked' {
  return core.tx(() => {
    if (record.scheduleId !== null) {
      const schedule = readScheduleRow(core, record.scheduleId)
      if (schedule && String(schedule.group_id) !== record.groupId) return 'blocked'
    }
    const existingRow = readNotificationRow(core, record.id)
    if (!existingRow) {
      core.db.prepare(
        `INSERT INTO fleet_notification (
           id, kind, severity, title, body, schedule_id, run_id, session_key, channels_json,
           created_at, read_at, group_id, updated_at, source_machine_id, updated_by_machine
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        record.id,
        record.kind,
        record.severity,
        record.title,
        record.body,
        record.scheduleId,
        record.runId,
        record.sessionKey,
        JSON.stringify(record.channels),
        record.createdAt,
        record.readAt,
        record.groupId,
        record.updatedAt,
        record.sourceMachineId,
        record.updatedByMachine
      )
      return 'applied'
    }
    const existing = notificationSyncRecordFromRow(existingRow)
    const mergedReadAt = earliestReadAt(existing.readAt, record.readAt)
    const mergedUpdatedAt = Math.max(existing.updatedAt, record.updatedAt)
    if (mergedReadAt === existing.readAt && mergedUpdatedAt === existing.updatedAt) {
      return record.readAt === existing.readAt && record.updatedAt === existing.updatedAt ? 'deduped' : 'stale'
    }
    if (mergedReadAt === existing.readAt && mergedUpdatedAt <= existing.updatedAt) return 'stale'
    core.db.prepare(
      `UPDATE fleet_notification SET read_at = ?, updated_at = ?, updated_by_machine = ? WHERE id = ?`
    ).run(mergedReadAt, mergedUpdatedAt, record.updatedByMachine, record.id)
    return 'applied'
  })
}
