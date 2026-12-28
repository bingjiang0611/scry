import { createHash } from 'node:crypto'
import type { HistoryReaderConnection } from '../conversation-history-reader'
import { ORCHESTRATION_SERVER_NAME } from './orchestration-injection'
import type { ProviderRunRequest } from './types'

/**
 * W32-B: Pi's history extension is launched with a credential in its environment and
 * reads it once at process start. Two properties follow, and both live here so the
 * run loop, the readiness command and the pool decision cannot disagree.
 *
 * - The launch authority is session-scoped when the base endpoint injected one, so a
 *   pooled Pi process can serve later turns of the same session. The per-run reader
 *   (the fallback while a run has no session injection) still forbids reuse.
 * - The readiness tag is derived from the credential and never equals it: the
 *   extension computes the same tag from the token it holds, so the parent can name
 *   the readiness command without writing the token anywhere.
 */
export function piSessionReadyTag(credential: string): string {
  return createHash('sha256').update(credential).digest('hex').slice(0, 12)
}

export function piHistoryAuthority(
  request: Pick<ProviderRunRequest, 'orchestration' | 'historyReader'>
): HistoryReaderConnection | undefined {
  const injection = request.orchestration
  if (injection) {
    return {
      url: injection.url,
      token: injection.credential,
      snapshotId: piSessionReadyTag(injection.credential)
    }
  }
  return request.historyReader
}

/** A pooled process may serve the next turn only when its authority is session-scoped. */
export function piMayReuse(
  request: Pick<ProviderRunRequest, 'orchestration' | 'historyReader'>
): boolean {
  return request.orchestration !== undefined || request.historyReader === undefined
}

/** The env the extension reads once at start; the command line only carries its path. */
export function piExtensionEnv(
  authority: HistoryReaderConnection,
  orchestration: { url: string; credential: string } | undefined
): Record<string, string> {
  return orchestration
    ? {
        SCRY_MCP_URL: orchestration.url,
        SCRY_MCP_TOKEN: orchestration.credential,
        SCRY_MCP_GROUP: ORCHESTRATION_SERVER_NAME,
        SCRY_HISTORY_READER_SNAPSHOT: authority.snapshotId
      }
    : {
        SCRY_HISTORY_READER_URL: authority.url,
        SCRY_HISTORY_READER_TOKEN: authority.token,
        SCRY_HISTORY_READER_SNAPSHOT: authority.snapshotId
      }
}
