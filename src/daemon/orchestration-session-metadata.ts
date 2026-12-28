import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { findNativeSession } from '../host-runtime/orchestration/native-session-lookup'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { AppSession } from '../main/app-store'
import { registerAppCatalogSession } from './orchestration-catalog-access'
import { syncDelegationDeliveries } from './session-delegation-delivery'

/**
 * D4: rename, pin and archive used to mutate the catalog file only. Nothing reached the projection,
 * so a device that read the session from the host kept the old title, and no record said who made
 * the change. Each change is now a command decided by the authority, authored by the caller.
 */
export type SessionMetadataChange =
  | { kind: 'rename'; title: string }
  | { kind: 'pin'; pinned: boolean }
  | { kind: 'archive'; archived: boolean }

export interface SessionMetadataRef {
  externalSessionId: string
  providerId: string
  agentProfileId?: string | undefined
  cwd: string
  catalogSession?: AppSession
}

export interface SessionMetadataResult {
  status: 'recorded' | 'unavailable'
  reason?: string
}

const COMMAND_TYPES = {
  rename: 'session.rename',
  pin: 'session.pin',
  unpin: 'session.unpin',
  archive: 'session.archive',
  restore: 'session.restore'
} as const

function commandFor(
  sessionKey: string,
  cwd: string,
  change: SessionMetadataChange,
  actor: string,
  at: number
): OrchestrationCommand {
  const shape = change.kind === 'rename' ? 'rename'
    : change.kind === 'pin' ? (change.pinned ? 'pin' : 'unpin')
      : (change.archived ? 'archive' : 'restore')
  const payload = shape === 'rename'
    ? { sessionKey, title: change.kind === 'rename' ? change.title : '' }
    : { sessionKey }
  return {
    type: COMMAND_TYPES[shape],
    commandId: `metadata:${shape}:${sessionKey}:${at}`,
    actor,
    scope: 'system',
    at,
    cwd,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as OrchestrationCommand
}

export function recordSessionMetadata(
  sink: EventSink | undefined,
  input: SessionMetadataRef & { change: SessionMetadataChange; actor: string },
  now: number,
  options: { pump?: () => void; log?: (line: string) => void } = {}
): SessionMetadataResult {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  if (sink.isWriteIndeterminate()) return { status: 'unavailable', reason: 'orchestration_write_indeterminate' }
  if (/^peer:[0-9a-f]{64}$/.test(input.actor)) sink.authorizeActor(input.actor)
  const identity = {
    sessionId: input.externalSessionId,
    provider: input.providerId,
    profile: input.agentProfileId ?? null,
    cwd: input.cwd
  }
  let row = findNativeSession(sink, identity)
  if (!row && input.catalogSession) {
    const catalog = input.catalogSession
    const matches = catalog.providerId === input.providerId && catalog.agentProfileId === input.agentProfileId &&
      catalog.cwd === input.cwd && (catalog.externalSessionId ?? catalog.sessionId) === input.externalSessionId
    if (!matches) return { status: 'unavailable', reason: 'catalog_session_mismatch' }
    try {
      row = registerAppCatalogSession(sink, catalog)
    } catch (error) {
      return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
  }
  if (!row) return { status: 'unavailable', reason: 'session_not_found' }
  if (row.cwd === null) return { status: 'unavailable', reason: 'session_without_cwd' }
  const result = sink.execute(commandFor(row.sessionKey, row.cwd, input.change, input.actor, now))
  if (result.kind === 'rejected') return { status: 'unavailable', reason: result.reason }
  if (input.change.kind === 'archive' && !input.change.archived) {
    try {
      syncDelegationDeliveries(sink, {
        now,
        ...(options.pump ? { pump: options.pump } : {})
      })
    } catch (error) {
      options.log?.(`daemon.delegation-sync-failed trigger=restore ${error instanceof Error ? error.message : 'unknown'}`)
    }
  }
  return { status: 'recorded' }
}
