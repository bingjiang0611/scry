import { FleetStoreError } from './fleet-store-types'
import { parsePullResponse, parsePushResponse, parseSyncRequest } from './fleet-sync-parse'
import {
  FleetSyncError,
  type FleetSync,
  type FleetSyncOptions,
  type FleetSyncPeer,
  type FleetSyncPeerOutcome
} from './fleet-sync-types'

const MAX_ROUNDS = 50

function validPeer(value: unknown): FleetSyncPeer | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 128 || input.id.includes('\0')) return null
  if (typeof input.label !== 'string' || input.label.length > 200) return null
  if (typeof input.online !== 'boolean') return null
  return { id: input.id, label: input.label, online: input.online }
}

export function createFleetSync(options: FleetSyncOptions): FleetSync {
  if (!options || !options.store || !options.transport) {
    throw new FleetSyncError('sync_invalid_transport', 'store and transport are required')
  }
  const { store, transport } = options
  if (typeof transport.localId !== 'string' || transport.localId !== store.localId) {
    throw new FleetSyncError('sync_invalid_transport', 'transport.localId must match store.localId')
  }
  if (typeof transport.peers !== 'function' || typeof transport.call !== 'function') {
    throw new FleetSyncError('sync_invalid_transport', 'transport must expose peers() and call()')
  }
  const clock = options.clock ?? Date.now
  const batchSize = options.batchSize ?? 100
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) {
    throw new FleetSyncError('sync_invalid_transport', 'batchSize must be 1..500')
  }

  const peerAuthorized = (peerId: string, groupId: string): boolean => {
    if (!store.isGroupMember(groupId, peerId)) return false
    return options.authorizePeer === undefined || options.authorizePeer(peerId, groupId) === true
  }

  const allowedGroupsFor = (peerId: string): Set<string> => {
    const allowed = new Set<string>()
    for (const group of store.listGroups()) {
      if (peerAuthorized(peerId, group.id)) allowed.add(group.id)
    }
    return allowed
  }

  const handle = async (peerId: string, request: unknown): Promise<unknown> => {
    if (typeof peerId !== 'string' || peerId.length === 0 || peerId.length > 128 || peerId.includes('\0')) {
      throw new FleetSyncError('sync_invalid_request', 'invalid peer id')
    }
    const parsed = parseSyncRequest(request)
    const allowed = allowedGroupsFor(peerId)
    if (parsed.op === 'sync.pull') {
      const page = store.listSyncChanges({ afterSeq: parsed.cursor, limit: parsed.limit, allowedGroupIds: allowed })
      return {
        version: 1,
        epoch: store.syncEpoch(),
        changes: page.changes,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore
      }
    }
    for (const change of parsed.changes) {
      if (!allowed.has(change.groupId)) {
        throw new FleetSyncError('sync_unauthorized', `peer ${peerId} is not authorized for group ${change.groupId}`)
      }
    }
    const result = store.applySyncChanges(parsed.changes, peerId)
    if (parsed.changes.length > 0) {
      store.appendAudit({
        action: 'sync.push',
        entityKind: 'sync',
        entityId: peerId,
        detail: { received: result.received, applied: result.applied, stale: result.stale, deduped: result.deduped, blocked: result.blocked }
      })
    }
    return { version: 1, epoch: store.syncEpoch(), result }
  }

  const syncPeer = async (peer: FleetSyncPeer): Promise<FleetSyncPeerOutcome> => {
    const state = store.getSyncPeerState(peer.id)
    const allowed = allowedGroupsFor(peer.id)
    if (allowed.size === 0) {
      return { peerId: peer.id, status: 'skipped', pushed: 0, pulled: 0, applied: 0, blocked: 0 }
    }
    let pushed = 0
    let pulled = 0
    let applied = 0
    let blocked = 0
    let pushCursor = state.pushCursor
    let pullCursor = state.pullCursor
    let remoteEpoch = state.remoteEpoch
    let resetForEpoch = false
    let pushResetForEpoch = false
    const localEpoch = store.syncEpoch()
    const ensureCurrent = () => {
      if (store.syncEpoch() !== localEpoch) throw new FleetSyncError('sync_unauthorized', 'group_membership_changed')
    }

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      let reply = parsePullResponse(
        await transport.call(peer.id, { op: 'sync.pull', version: 1, cursor: pullCursor, limit: batchSize })
      )
      ensureCurrent()
      if (remoteEpoch !== null && reply.epoch !== remoteEpoch && !resetForEpoch) {
        resetForEpoch = true
        pullCursor = 0
        pushCursor = 0
        store.resetSyncPeerCursor(peer.id, 'pull')
        store.resetSyncPeerCursor(peer.id, 'push')
        reply = parsePullResponse(
          await transport.call(peer.id, { op: 'sync.pull', version: 1, cursor: 0, limit: batchSize })
        )
        ensureCurrent()
      }
      remoteEpoch = reply.epoch
      if (reply.changes.length > 0) {
        const result = store.applySyncChanges(reply.changes, peer.id)
        pulled += reply.changes.length
        applied += result.applied
        blocked += result.blocked
      }
      pullCursor = reply.nextCursor
      store.setSyncPeerState(peer.id, {
        pullCursor,
        pushCursor,
        remoteEpoch,
        lastSyncAt: clock(),
        lastError: null
      })
      if (!reply.hasMore) break
      if (round === MAX_ROUNDS - 1) throw new FleetSyncError('sync_invalid_response', 'pull pagination did not converge')
    }

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const page = store.listSyncChanges({
        afterSeq: pushCursor,
        limit: batchSize,
        allowedGroupIds: allowed
      })
      if (page.changes.length === 0) break
      const reply = parsePushResponse(
        await transport.call(peer.id, {
          op: 'sync.push',
          version: 1,
          epoch: localEpoch,
          changes: page.changes
        })
      )
      ensureCurrent()
      if (remoteEpoch !== null && reply.epoch !== remoteEpoch && !pushResetForEpoch) {
        pushResetForEpoch = true
        pushCursor = 0
        store.resetSyncPeerCursor(peer.id, 'push')
        remoteEpoch = reply.epoch
        round = -1
        continue
      }
      remoteEpoch = reply.epoch
      pushed += page.changes.length
      applied += reply.result.applied
      blocked += reply.result.blocked
      pushCursor = page.nextCursor
      store.setSyncPeerState(peer.id, {
        pullCursor,
        pushCursor,
        remoteEpoch,
        lastSyncAt: clock(),
        lastError: null
      })
      if (!page.hasMore) break
      if (round === MAX_ROUNDS - 1) throw new FleetSyncError('sync_invalid_response', 'push pagination did not converge')
    }

    store.appendAudit({
      action: 'sync.peer',
      entityKind: 'sync',
      entityId: peer.id,
      detail: { pushed, pulled, applied, blocked }
    })
    return { peerId: peer.id, status: 'synced', pushed, pulled, applied, blocked }
  }

  const sync = async (peerId?: string): Promise<{ peers: FleetSyncPeerOutcome[] }> => {
    const rawPeers = transport.peers()
    if (!Array.isArray(rawPeers)) throw new FleetSyncError('sync_invalid_transport', 'peers() must return an array')
    const peers: FleetSyncPeer[] = []
    const seen = new Set<string>()
    for (const raw of rawPeers) {
      const peer = validPeer(raw)
      if (!peer) throw new FleetSyncError('sync_invalid_transport', 'peers() returned an invalid peer')
      if (seen.has(peer.id)) throw new FleetSyncError('sync_invalid_transport', `duplicate peer id: ${peer.id}`)
      seen.add(peer.id)
      if (peer.id !== store.localId) peers.push(peer)
    }
    let targets = peers
    if (peerId !== undefined) {
      const target = peers.find((peer) => peer.id === peerId)
      if (!target) throw new FleetSyncError('sync_peer_unavailable', `unknown peer: ${peerId}`)
      targets = [target]
    }
    const outcomes: FleetSyncPeerOutcome[] = []
    for (const peer of targets) {
      if (!peer.online) {
        outcomes.push({ peerId: peer.id, status: 'offline', pushed: 0, pulled: 0, applied: 0, blocked: 0 })
        continue
      }
      try {
        outcomes.push(await syncPeer(peer))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        store.setSyncPeerState(peer.id, { lastError: message, lastSyncAt: clock() })
        outcomes.push({ peerId: peer.id, status: 'failed', pushed: 0, pulled: 0, applied: 0, blocked: 0, error: message })
      }
    }
    return { peers: outcomes }
  }

  return { handle, sync }
}

export { FleetSyncError } from './fleet-sync-types'
export type * from './fleet-sync-types'
export { FleetStoreError }
