import { ipcRenderer } from 'electron'
import type {
  PendingMessageCaller,
  SessionMessageGrantDecisionInput,
  SessionMessageGrantDecisionResult,
  SessionMessageGrantsResult,
  SessionMessageRevokeResult,
  SessionMessageSetEnabledInput,
  SessionMessageSetEnabledResult,
  SessionMessageStopAllResult
} from '../shared/session-messaging-ipc'

/**
 * W32-C cross-session controls. Each method is one channel; main answers it from the daemon, and a
 * rejection surfaces as a thrown `code` the renderer maps through `ipcErrorMessage`.
 *
 * Channel names stay string literals rather than constants: the IPC matrix scans preload and main
 * for the literals, so a constant would hide the channel from that scan.
 */
export const sessionMessagingApi = {
  onCollaborationChanged: (callback: (sessions: string[]) => void): (() => void) => {
    const listener = (_: unknown, sessions: string[]): void => callback(sessions)
    ipcRenderer.on('sessionMessaging:changed', listener)
    return () => ipcRenderer.removeListener('sessionMessaging:changed', listener)
  },

  sessionMessagingPendingCallers: (): Promise<PendingMessageCaller[]> =>
    ipcRenderer.invoke('sessionMessaging:grants', { pendingCallers: true }),

  sessionMessagingGrants: (owner: string | { runId: string }, rootId?: string): Promise<SessionMessageGrantsResult> =>
    ipcRenderer.invoke('sessionMessaging:grants', { ...(typeof owner === 'string' ? { sessionKey: owner } : owner), ...(rootId ? { rootId } : {}) }),

  sessionMessagingGrantDecision: (
    input: SessionMessageGrantDecisionInput
  ): Promise<SessionMessageGrantDecisionResult> =>
    ipcRenderer.invoke('sessionMessaging:grantDecision', input),

  sessionMessagingRevoke: (grantId: string): Promise<SessionMessageRevokeResult> =>
    ipcRenderer.invoke('sessionMessaging:revoke', { grantId }),

  sessionMessagingSetEnabled: (input: SessionMessageSetEnabledInput): Promise<SessionMessageSetEnabledResult> =>
    ipcRenderer.invoke('sessionMessaging:setEnabled', input),

  sessionMessagingStopAll: (sessionKey: string, rootId?: string, runId?: string): Promise<SessionMessageStopAllResult> =>
    ipcRenderer.invoke('sessionMessaging:stopAll', { sessionKey, ...(rootId ? { rootId } : {}), ...(runId ? { runId } : {}) })
}
