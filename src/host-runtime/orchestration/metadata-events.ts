import type { EventSink } from './event-sink'

/**
 * D4: rename, pin and archive were recorded as events before the catalog file write, so the event is
 * the authority for exactly the field it names. Everything else about a session stays derivable from
 * the file or Provider history, which is why the mapping is per field instead of per session.
 */
export const METADATA_EVENT_TYPES = {
  title: ['session.renamed'],
  pinnedAt: ['session.pinned', 'session.unpinned'],
  archivedAt: ['session.archived', 'session.restored']
} as const

export type MetadataField = keyof typeof METADATA_EVENT_TYPES

const ALL_METADATA_EVENT_TYPES = [...new Set(Object.values(METADATA_EVENT_TYPES).flat())]

export function metadataEventSessions(sink: EventSink): Record<MetadataField, ReadonlySet<string>> {
  const rows = sink.handle.db.prepare(
    `SELECT type, session_key AS key FROM orch_event
     WHERE type IN (${ALL_METADATA_EVENT_TYPES.map((type) => `'${type}'`).join(', ')})`
  ).all() as { type: string; key: string }[]
  const sessions = { title: new Set<string>(), pinnedAt: new Set<string>(), archivedAt: new Set<string>() }
  for (const row of rows) {
    for (const field of Object.keys(METADATA_EVENT_TYPES) as MetadataField[]) {
      if ((METADATA_EVENT_TYPES[field] as readonly string[]).includes(row.type)) sessions[field].add(row.key)
    }
  }
  return sessions
}