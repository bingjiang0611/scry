import type { AppSessionRef, createAppSessionStore } from '../app-store'
import type { ConversationStore } from '../conversation-store'
import { isSessionProviderId } from '../app-store'
import { archiveSessionAndStop } from '../session-archive'
import { LOCAL_USER_ACTOR } from '../../host-runtime/orchestration/types'

/**
 * D4: rename, pin and archive change the catalog file. The authority records the same change as an
 * event first, so the projection and every device see it, and the event names the caller. The event
 * carries the identity of a session the projection may not know yet, so the catalog row registers
 * it. The file write follows a recorded event; a session without a catalog row cannot record.
 */
export type SessionMetadataChange =
  | { kind: 'rename'; title: string }
  | { kind: 'pin'; pinned: boolean }
  | { kind: 'archive'; archived: boolean }

export interface SessionMetadataDeps {
  appSessionStore: () => ReturnType<typeof createAppSessionStore>
  conversationStore: () => ConversationStore
  getStartupManagedRecovery: () => Promise<void>
  providerSessionKey: (providerId: import('../../shared/provider').ProviderId, cwd: string, externalSessionId: string, agentProfileId?: string) => string
  adoptingSessionKeys: ReadonlySet<string>
  getRuns: () => { activeStates: () => Parameters<typeof archiveSessionAndStop>[2] }
  requestRunStop: Parameters<typeof archiveSessionAndStop>[3]
  dockBadge: { remove: (key: string) => void }
  recordSessionMetadata?: (input: {
    externalSessionId: string
    providerId: string
    agentProfileId?: string | undefined
    cwd: string
    change: SessionMetadataChange
    actor: string
    catalogSession?: import('../app-store').AppSession
  }) => { status: 'recorded' | 'unavailable'; reason?: string } | Promise<{ status: 'recorded' | 'unavailable'; reason?: string }>
}

export function sessionRefFromRequest(p: unknown): AppSessionRef | null {
  if (!p || typeof p !== 'object') return null
  const request = p as Partial<AppSessionRef>
  if (typeof request.externalSessionId !== 'string' || !request.externalSessionId) return null
  if (!isSessionProviderId(request.providerId)) return null
  if (request.agentProfileId != null && typeof request.agentProfileId !== 'string') return null
  return {
    providerId: request.providerId,
    agentProfileId: request.agentProfileId,
    cwd: typeof request.cwd === 'string' ? request.cwd : '',
    externalSessionId: request.externalSessionId
  }
}

export function createSessionMetadataOps(deps: SessionMetadataDeps) {
  async function changeLegacySessionMetadata(
    ref: AppSessionRef,
    change: () => boolean,
    meta?: { change: SessionMetadataChange; actor: string }
  ): Promise<boolean> {
    if (ref.providerId === 'legacy_unknown') return change()
    await deps.getStartupManagedRecovery()
    await deps.conversationStore().assertLegacyWriteAllowed({
      ...ref, providerId: ref.providerId, nativeSessionId: ref.externalSessionId
    })
    if (deps.adoptingSessionKeys.has(
      deps.providerSessionKey(ref.providerId, ref.cwd, ref.externalSessionId, ref.agentProfileId)
    )) {
      throw new Error('会话已归属统一对话或正在迁移，请从统一对话管理')
    }
    if (meta) {
      const catalogSession = deps.appSessionStore().load().find((session) =>
        session.providerId === ref.providerId && session.agentProfileId === ref.agentProfileId &&
        session.cwd === ref.cwd && (session.externalSessionId ?? session.sessionId) === ref.externalSessionId)
      const recorded = await deps.recordSessionMetadata?.({
        externalSessionId: ref.externalSessionId,
        providerId: ref.providerId,
        agentProfileId: ref.agentProfileId,
        cwd: ref.cwd,
        change: meta.change,
        actor: meta.actor,
        ...(catalogSession ? { catalogSession } : {})
      })
      if (recorded?.status !== 'recorded') {
        throw new Error(recorded?.reason ?? 'orchestration_unavailable')
      }
    }
    return await change()
  }

  // 名称、置顶与存档只改 catalog，不动 Provider transcript 或 turn/usage/trace 数据。
  const renameSession = (p: unknown, title: unknown): Promise<boolean> | boolean => {
    const ref = sessionRefFromRequest(p)
    if (!ref || typeof (p as AppSessionRef).cwd !== 'string') throw new Error('无效的会话重命名请求')
    return changeLegacySessionMetadata(ref, () => deps.appSessionStore().rename(ref, title),
      typeof title === 'string' ? { change: { kind: 'rename', title }, actor: LOCAL_USER_ACTOR } : undefined)
  }

  const setSessionPinned = (p: unknown, pinned: unknown): Promise<boolean> | boolean => {
    const ref = sessionRefFromRequest(p)
    if (!ref || typeof pinned !== 'boolean') throw new Error('无效的置顶请求')
    return changeLegacySessionMetadata(ref, () => deps.appSessionStore().setPinned(ref, pinned),
      typeof pinned === 'boolean' ? { change: { kind: 'pin', pinned }, actor: LOCAL_USER_ACTOR } : undefined)
  }

  const setSessionArchived = (p: unknown, archived: unknown): Promise<boolean> | boolean => {
    const ref = sessionRefFromRequest(p)
    if (!ref || typeof archived !== 'boolean') throw new Error('无效的存档请求')
    return changeLegacySessionMetadata(ref, () => archived
      ? archiveSessionAndStop(deps.appSessionStore(), ref, deps.getRuns().activeStates(), deps.requestRunStop,
        (key: string) => deps.dockBadge.remove(key))
      : deps.appSessionStore().setArchived(ref, false),
      typeof archived === 'boolean' ? { change: { kind: 'archive', archived }, actor: LOCAL_USER_ACTOR } : undefined)
  }

  return { changeLegacySessionMetadata, renameSession, setSessionPinned, setSessionArchived }
}
