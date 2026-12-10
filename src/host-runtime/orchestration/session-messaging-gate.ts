import { findActiveGrantRaw, readGrantRaw, readLimitCountRaw } from './event-sink-queries'
import { prepareEventSinkStatements, type EventSinkStatements } from './event-sink-statements'
import type { OrchestrationDbHandle } from './db'
import type { SessionMessageGrantRow } from './types'

/**
 * W32-A: the reads a delivery gate makes before it hands a message to `dispatchMessage`. They cover
 * the deliveries that never become a run — a steered message has no `run.submit`, so `decide()`
 * never sees it, and the grant, hop and ceiling checks have to happen here instead.
 *
 * The statements are the same ones the read view uses, prepared once per database so a send does not
 * re-prepare the whole statement set.
 */
export interface DeliveryGateReads {
  getGrant(grantId: string): SessionMessageGrantRow | undefined
  findActiveGrant(callerSessionKey: string, targetSessionKey: string): SessionMessageGrantRow | undefined
  getLimitCount(kind: string, scopeKey: string, since: number): number
}

const prepared = new WeakMap<object, EventSinkStatements>()

export function deliveryGateReads(handle: OrchestrationDbHandle): DeliveryGateReads {
  let stmts = prepared.get(handle.db)
  if (!stmts) {
    stmts = prepareEventSinkStatements(handle.db)
    prepared.set(handle.db, stmts)
  }
  const read = stmts
  return {
    getGrant: (grantId) => readGrantRaw(read, grantId),
    findActiveGrant: (caller, target) => findActiveGrantRaw(read, caller, target),
    getLimitCount: (kind, scopeKey, since) => readLimitCountRaw(read, kind, scopeKey, since)
  }
}
