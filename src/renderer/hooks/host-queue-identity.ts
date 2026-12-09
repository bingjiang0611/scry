import type { ProjectMeta, SessionMeta } from '../../preload'

/**
 * The identity the host needs to find a session's queue. The host matches provider, profile, cwd and
 * native id exactly, so every field has to be the one this session was recorded with.
 */
export interface HostQueueIdentity {
  providerId?: string
  agentProfileId?: string | null
  cwd?: string
}

/**
 * The session's own identity, not what the interface currently shows. A user can select another
 * Provider in the composer while an older session stays on screen; that selection is not the Provider
 * that ran this session, and the host cannot look it up with it.
 *
 * The App's session record is that identity once the session has one. Before it exists — a brand new
 * session whose first turn is still starting — the current selection *is* what the session ran with,
 * so it stands in until the record replaces it.
 */
export function hostQueueSessionIdentity(input: {
  sessionId: string | null
  selectedProviderId: string | null
  selectedProfileId?: string | null
  selectedCwd: string | null
  projects: readonly ProjectMeta[]
}): HostQueueIdentity {
  const found = input.sessionId ? findRecord(input.projects, input.sessionId) : null
  const cwd = found ? found.record.cwd ?? found.project.cwd : input.selectedCwd
  const providerId = found ? found.record.providerId : input.selectedProviderId
  const agentProfileId = found ? found.record.agentProfileId : input.selectedProfileId
  return {
    ...(providerId ? { providerId } : {}),
    ...(agentProfileId ? { agentProfileId } : {}),
    ...(cwd ? { cwd } : {})
  }
}

function findRecord(
  projects: readonly ProjectMeta[],
  sessionId: string
): { project: ProjectMeta; record: SessionMeta } | null {
  for (const project of projects) {
    for (const record of project.sessions) {
      if (record.externalSessionId === sessionId || record.sessionId === sessionId) return { project, record }
    }
  }
  return null
}
