import type { SessionMessageErrorCode, SessionMessageMode } from './session-messaging'

export type SessionMessageDeliveryState =
  | 'pending'
  | 'started'
  | 'queued'
  | 'steered'
  | 'restarted'
  | 'rejected'

export interface SessionMessageOutboundCard {
  messageId: string
  callerSessionKey: string
  targetSessionKey: string
  targetTitle: string | null
  mode: SessionMessageMode
  delivery: SessionMessageDeliveryState
  hop: number
  runId?: string
  queuePosition?: number
  errorCode?: SessionMessageErrorCode
  errorMessage?: string
  createdAt: number
}

export interface SessionMessageSource {
  callerSessionKey: string
  callerTitle: string | null
  messageId: string
}

export type SessionMessageGrantChoice = 'once' | 'session' | 'deny'

export interface SessionMessageGrantRequest {
  message?: string
  callerSessionKey: string
  callerTitle: string | null
  targetSessionKey: string
  targetTitle: string | null
}

export interface SessionMessageGrantSummary {
  targetTitle?: string | null
  grantId: string
  callerSessionKey: string
  callerTitle: string | null
  targetSessionKey: string
  createdAt: number
}

export interface SessionMessagingHeaderModel {
  enabled: boolean
  pending: number
  stopRequested?: boolean
}
