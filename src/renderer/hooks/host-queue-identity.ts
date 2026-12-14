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
  const found = input.sessionId
    ? findRecord(input.projects, input.sessionId, { profileId: input.selectedProfileId ?? null, cwd: input.selectedCwd })
    : null
  const cwd = found ? found.record.cwd ?? found.project.cwd : input.selectedCwd
  const providerId = found ? found.record.providerId : input.selectedProviderId
  const agentProfileId = found ? found.record.agentProfileId : input.selectedProfileId
  return {
    ...(providerId ? { providerId } : {}),
    ...(agentProfileId ? { agentProfileId } : {}),
    ...(cwd ? { cwd } : {})
  }
}

/**
 * One native session id can belong to several records: two Agents sharing it keep a row each, and the
 * id alone cannot say which one is on screen. The picked row is the only thing that can, so a shared
 * id resolves to the row that matches it — never to whichever row happens to come first.
 */
function findRecord(
  projects: readonly ProjectMeta[],
  sessionId: string,
  picked: { profileId: string | null; cwd: string | null }
): { project: ProjectMeta; record: SessionMeta } | null {
  const matches: Array<{ project: ProjectMeta; record: SessionMeta }> = []
  for (const project of projects) {
    for (const record of project.sessions) {
      if (record.externalSessionId === sessionId || record.sessionId === sessionId) matches.push({ project, record })
    }
  }
  if (matches.length <= 1) return matches[0] ?? null
  // The profile is what tells two Agents apart; cwd cannot, because the session may run in a worktree
  // while the renderer's cwd stays the project root. Narrow by cwd only inside the picked profile, and
  // fall back to cwd alone when the selection names no profile at all.
  const byProfile = picked.profileId === null
    ? []
    : matches.filter((match) => match.record.agentProfileId === picked.profileId)
  const pool = byProfile.length > 0 ? byProfile : matches
  const inCwd = pool.filter((match) => !picked.cwd || (match.record.cwd ?? match.project.cwd) === picked.cwd)
  return (inCwd[0] ?? pool[0])!
}
