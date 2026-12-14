import type { ProviderId } from '../shared/provider'
import { readTraceArchiveAsync } from './transcript-archive-read'
import { upsertTraceArchiveTurnAsync } from './transcript-archive'

/**
 * G6: the archive keeps every turn — it is the audit record — and a discarded one carries the mark
 * every reader filters on. Writing the whole turn back keeps one file per turn, so a reader that
 * only reads one turn sees the same answer as a reader that reads the session.
 *
 * Idempotent: a turn that is already marked at or before `at` is not rewritten, so a retried rewind
 * neither changes mtimes nor invalidates a cached page.
 */
export async function discardTraceArchiveTurns(input: {
  userDataDir: string
  cwd: string
  sessionId: string
  providerId: ProviderId | undefined
  runIds: ReadonlySet<string>
  at: number
}): Promise<{ marked: number; failed: number }> {
  if (input.runIds.size === 0) return { marked: 0, failed: 0 }
  // The archive is keyed by the Session's own Provider; an unknown one is the legacy default.
  const archive = await readTraceArchiveAsync({
    userDataDir: input.userDataDir,
    cwd: input.cwd,
    sessionId: input.sessionId,
    providerId: input.providerId ?? 'claude'
  })
  if (!archive) return { marked: 0, failed: 0 }
  let marked = 0
  let failed = 0
  for (const turn of archive.turns) {
    if (!input.runIds.has(turn.runId)) continue
    if (turn.discardedAt !== undefined) continue
    const written = await upsertTraceArchiveTurnAsync({
      userDataDir: input.userDataDir,
      cwd: input.cwd,
      sessionId: input.sessionId,
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(archive.runtimeProvider === undefined ? {} : { runtimeProvider: archive.runtimeProvider }),
      turn: { ...turn, discardedAt: input.at }
    })
    if (written) marked += 1
    else failed += 1
  }
  return { marked, failed }
}