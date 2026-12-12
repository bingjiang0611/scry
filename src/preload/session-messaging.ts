import { ipcRenderer } from 'electron'
import type {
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
 */
export const sessionMessagingApi = {
  sessionMessagingGrants: (sessionKey: string): Promise<SessionMessageGrantsResult> =>
    ipcRenderer.invoke('sessionMessaging:grants', { sessionKey }),

  sessionMessagingGrantDecision: (
    input: SessionMessageGrantDecisionInput
  ): Promise<SessionMessageGrantDecisionResult> =>
    ipcRenderer.invoke('sessionMessaging:grantDecision', input),

  sessionMessagingRevoke: (grantId: string): Promise<SessionMessageRevokeResult> =>
    ipcRenderer.invoke('sessionMessaging:revoke', { grantId }),

  sessionMessagingSetEnabled: (input: SessionMessageSetEnabledInput): Promise<SessionMessageSetEnabledResult> =>
    ipcRenderer.invoke('sessionMessaging:setEnabled', input),

  sessionMessagingStopAll: (sessionKey: string): Promise<SessionMessageStopAllResult> =>
    ipcRenderer.invoke('sessionMessaging:stopAll', { sessionKey })
}
