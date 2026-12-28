import type { FleetSyncChange, FleetSyncApplyResult } from './fleet-store-types'
import {
  FleetSyncError,
  type FleetSyncPullResponse,
  type FleetSyncPushResponse
} from './fleet-sync-types'
import {
  flag,
  integer,
  object,
  only,
  optionalInteger,
  parseSyncChange,
  text,
  type Fields
} from './fleet-sync-parse-records'

const MAX_BATCH = 500

export type FleetSyncRequest =
  | { op: 'sync.pull'; version: 1; cursor: number; limit: number }
  | { op: 'sync.push'; version: 1; epoch: string; changes: FleetSyncChange[] }

function invalid(message: string): never {
  throw new FleetSyncError('sync_invalid_request', message)
}

export function parseSyncRequest(value: unknown): FleetSyncRequest {
  const input = object(value, 'request')
  if (typeof input.op !== 'string' || input.op.length === 0) invalid('op must be a non-empty string')
  if (!input.op.startsWith('sync.')) throw new FleetSyncError('sync_unsupported_op', `unknown fleet sync op: ${input.op}`)
  switch (input.op) {
    case 'sync.pull': {
      only(input, ['op', 'version', 'cursor', 'limit'], 'request')
      if (input.version !== 1) invalid('version must be 1')
      const cursor = optionalInteger(input.cursor, 'cursor', 0) ?? 0
      const limit = optionalInteger(input.limit, 'limit', 1, MAX_BATCH) ?? 100
      return { op: 'sync.pull', version: 1, cursor, limit }
    }
    case 'sync.push': {
      only(input, ['op', 'version', 'epoch', 'changes'], 'request')
      if (input.version !== 1) invalid('version must be 1')
      const epoch = text(input.epoch, 'epoch', 1, 128)
      if (!Array.isArray(input.changes) || input.changes.length > MAX_BATCH) {
        invalid(`changes must be an array of at most ${MAX_BATCH} entries`)
      }
      const changes = input.changes.map((change, index) => parseSyncChange(change, `changes[${index}]`))
      return { op: 'sync.push', version: 1, epoch, changes }
    }
    default:
      throw new FleetSyncError('sync_unsupported_op', `unknown fleet sync op: ${input.op}`)
  }
}

function responseGuard<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof FleetSyncError && error.code === 'sync_invalid_request') {
      throw new FleetSyncError('sync_invalid_response', `sync_invalid_response: ${error.message}`)
    }
    throw error
  }
}

function parseApplyResult(value: unknown): FleetSyncApplyResult {
  const input = object(value, 'response.result')
  only(input, ['received', 'applied', 'stale', 'deduped', 'blocked'], 'response.result')
  return {
    received: integer(input.received, 'response.result.received', 0),
    applied: integer(input.applied, 'response.result.applied', 0),
    stale: integer(input.stale, 'response.result.stale', 0),
    deduped: integer(input.deduped, 'response.result.deduped', 0),
    blocked: integer(input.blocked, 'response.result.blocked', 0)
  }
}

export function parsePullResponse(value: unknown): FleetSyncPullResponse {
  return responseGuard(() => {
    const input = object(value, 'response')
    only(input, ['version', 'epoch', 'changes', 'nextCursor', 'hasMore'], 'response')
    if (input.version !== 1) invalid('response.version must be 1')
    const epoch = text(input.epoch, 'response.epoch', 1, 128)
    if (!Array.isArray(input.changes) || input.changes.length > MAX_BATCH) {
      invalid(`response.changes must be an array of at most ${MAX_BATCH} entries`)
    }
    const changes = input.changes.map((change, index) => parseSyncChange(change, `response.changes[${index}]`))
    const nextCursor = integer(input.nextCursor, 'response.nextCursor', 0)
    const hasMore = flag(input.hasMore, 'response.hasMore')
    return { version: 1, epoch, changes, nextCursor, hasMore }
  })
}

export function parsePushResponse(value: unknown): FleetSyncPushResponse {
  return responseGuard(() => {
    const input: Fields = object(value, 'response')
    only(input, ['version', 'epoch', 'result'], 'response')
    if (input.version !== 1) invalid('response.version must be 1')
    const epoch = text(input.epoch, 'response.epoch', 1, 128)
    const result = parseApplyResult(input.result)
    return { version: 1, epoch, result }
  })
}
