import { createAppSessionStore, type AppSession, type AppSessionRef } from '../main/app-store'
import type { ProjectedMetadata, ProjectedMetadataEntry } from '../main/app-store-types'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { metadataEventSessions, type MetadataField } from '../host-runtime/orchestration/metadata-events'
import type { SessionProjectionRow } from '../host-runtime/orchestration/types'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { readCatalogProjectionRows } from './orchestration-catalog-access'

const METADATA_FIELDS: readonly MetadataField[] = ['title', 'pinnedAt', 'archivedAt']

function fileIdentity(row: AppSession): string {
  return JSON.stringify([
    row.providerId ?? 'legacy_unknown', row.agentProfileId ?? null, row.cwd ?? null,
    row.externalSessionId ?? row.sessionId
  ])
}

function projectionIdentity(row: SessionProjectionRow, nativeSessionId: string): string {
  return JSON.stringify([
    row.provider ?? 'legacy_unknown', row.profile ?? null, row.cwd, nativeSessionId
  ])
}

function changedMetadata(
  target: AppSession,
  projected: SessionProjectionRow,
  tracked: Record<MetadataField, ReadonlySet<string>>
): ProjectedMetadata {
  const meta: ProjectedMetadata = {}
  for (const field of METADATA_FIELDS) {
    if (!tracked[field].has(projected.sessionKey)) continue
    if ((target[field] ?? null) !== (projected[field] ?? null)) meta[field] = projected[field] ?? null
  }
  return meta
}

/**
 * D4: the event commits before the catalog file is written, so a failed write leaves the projection
 * ahead of the file. Replay the field each recorded metadata event owns; a title that only ever lived
 * in the file has no event and is left alone. Only rows that differ are patched, so the pass is
 * idempotent and never rewrites an already-correct file.
 */
export function reconcileCatalogMetadataFromProjection(sink: EventSink, userDataDir: string): { updated: number } {
  // Repairing a file from a projection whose committed state is unknowable would overwrite it with a guess.
  if (sink.isWriteIndeterminate()) return { updated: 0 }
  const tracked = metadataEventSessions(sink)
  if (!METADATA_FIELDS.some((field) => tracked[field].size)) return { updated: 0 }
  const byIdentity = new Map<string, SessionProjectionRow>()
  for (const row of readCatalogProjectionRows(sink)) {
    if (!row.cwd) continue
    const nativeSessionId = readBoundNativeSession(sink.handle.db, row.sessionKey)?.nativeSessionId ??
      row.catalog?.nativeSessionId ?? row.sessionKey
    const identity = projectionIdentity(row, nativeSessionId)
    const prior = byIdentity.get(identity)
    // The conversation row is the one row that describes the session; a legacy duplicate must not win it.
    if (!prior || (!prior.conversationId && row.conversationId)) byIdentity.set(identity, row)
  }
  if (!byIdentity.size) return { updated: 0 }
  const store = createAppSessionStore(userDataDir)
  const entries: ProjectedMetadataEntry[] = []
  for (const row of store.load()) {
    if (!row.providerId) continue
    const projected = byIdentity.get(fileIdentity(row))
    if (!projected) continue
    const meta = changedMetadata(row, projected, tracked)
    if (!Object.keys(meta).length) continue
    const ref: AppSessionRef = {
      providerId: row.providerId,
      agentProfileId: row.agentProfileId,
      cwd: row.cwd,
      externalSessionId: row.externalSessionId ?? row.sessionId
    }
    entries.push({ ref, meta })
  }
  return { updated: entries.length ? store.applyProjectedMetadata(entries) : 0 }
}