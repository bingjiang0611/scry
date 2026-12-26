import { createHash } from 'node:crypto'
import type { FleetStoreCore } from './fleet-store-core'
import type { FleetDatabase } from './fleet-store-schema'
import { FleetStoreError } from './fleet-store-types'

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

export function requestHash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

function receiptKey(op: string, clientRequestId: string): string {
  return `${op}|${clientRequestId}`
}

export function hasLocalRunReceipt(db: FleetDatabase, clientRequestId: string | null, runId: string): boolean {
  if (clientRequestId === null) return false
  return db.prepare(
    "SELECT 1 FROM fleet_idempotency WHERE client_request_id = ? AND op = 'run.create' AND subject_id = ?"
  ).get(receiptKey('run.create', clientRequestId), runId) !== undefined
}

export type ReceiptLookup<T> = { found: false } | { found: true; value: T }

export function readReceipt<T>(
  core: FleetStoreCore,
  op: string,
  clientRequestId: string | undefined,
  hash: string,
  legacyHashFor?: (subjectId: string | null) => string | undefined
): ReceiptLookup<T> {
  if (clientRequestId === undefined) return { found: false }
  const row = core.db
    .prepare('SELECT request_hash, response_json, subject_id FROM fleet_idempotency WHERE client_request_id = ?')
    .get(receiptKey(op, clientRequestId)) as
    | { request_hash?: string; response_json?: string; subject_id?: string | null }
    | undefined
  if (!row) return { found: false }
  const legacyHash = row.request_hash === hash ? undefined : legacyHashFor?.(row.subject_id ?? null)
  if (row.request_hash !== hash && row.request_hash !== legacyHash) {
    throw new FleetStoreError('idempotency_conflict', `clientRequestId reused with a different ${op} payload`)
  }
  return { found: true, value: JSON.parse(String(row.response_json)) as T }
}

export function writeReceipt(
  core: FleetStoreCore,
  op: string,
  clientRequestId: string | undefined,
  subjectId: string | null,
  hash: string,
  value: unknown
): void {
  if (clientRequestId === undefined) return
  core.db.prepare(
    `INSERT INTO fleet_idempotency (client_request_id, op, subject_id, request_hash, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(receiptKey(op, clientRequestId), op, subjectId, hash, JSON.stringify(value), core.now())
}
