import type { FleetStore, FleetSyncApplyResult } from './fleet-store-types'

export type FleetSyncErrorCode =
  | 'sync_invalid_request'
  | 'sync_invalid_response'
  | 'sync_unauthorized'
  | 'sync_unsupported_op'
  | 'sync_invalid_transport'
  | 'sync_peer_unavailable'

export class FleetSyncError extends Error {
  readonly code: FleetSyncErrorCode

  constructor(code: FleetSyncErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FleetSyncError'
    this.code = code
  }
}

export interface FleetSyncPeer {
  id: string
  label: string
  online: boolean
}

export interface FleetSyncTransport {
  localId: string
  peers(): readonly FleetSyncPeer[]
  call(peerId: string, request: unknown): Promise<unknown>
}

export interface FleetSyncOptions {
  store: FleetStore
  transport: FleetSyncTransport
  /** Optional restriction on top of persistent group membership; may deny a member, never grant a non-member. */
  authorizePeer?: (peerId: string, groupId: string) => boolean
  clock?: () => number
  batchSize?: number
}

export type FleetSyncPeerOutcome = {
  peerId: string
  status: 'synced' | 'offline' | 'skipped' | 'failed'
  pushed: number
  pulled: number
  applied: number
  blocked: number
  error?: string
}

export interface FleetSyncRunResult {
  peers: FleetSyncPeerOutcome[]
}

export interface FleetSyncPullResponse {
  version: 1
  epoch: string
  changes: import('./fleet-store-types').FleetSyncChange[]
  nextCursor: number
  hasMore: boolean
}

export interface FleetSyncPushResponse {
  version: 1
  epoch: string
  result: FleetSyncApplyResult
}

export interface FleetSync {
  handle(peerId: string, request: unknown): Promise<unknown>
  sync(peerId?: string): Promise<FleetSyncRunResult>
}
