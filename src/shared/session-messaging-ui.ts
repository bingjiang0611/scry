import type { SessionMessageErrorCode, SessionMessageMode } from './session-messaging'

/**
 * C's own shapes for the two sides of a cross-session message (design §8). A owns the orchestration
 * record; these are what the renderer needs to draw it, and what the typed IPC carries.
 */
export type SessionMessageDeliveryState =
  | 'pending'
  | 'started'
  | 'queued'
  | 'steered'
  | 'restarted'
  | 'rejected'

/** A's outbound card: everything the sending session shows about one message it sent. */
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

/** B's side: which session sent the turn the user is looking at, and the card it came from. */
export interface SessionMessageSource {
  callerSessionKey: string
  callerTitle: string | null
  messageId: string
}

export type SessionMessageGrantChoice = 'once' | 'session' | 'deny'

/** The first message of a session pair asks before it is delivered; default is deny. */
export interface SessionMessageGrantRequest {
  callerSessionKey: string
  callerTitle: string | null
  targetSessionKey: string
  targetTitle: string | null
}

export interface SessionMessageGrantSummary {
  grantId: string
  callerSessionKey: string
  callerTitle: string | null
  targetSessionKey: string
  createdAt: number
}

/** The session header's cross-session controls (design §8, one-click stop). */
export interface SessionMessagingHeaderModel {
  /** When off, every credential of this session is revoked and later messages are refused. */
  enabled: boolean
  /** Agent-started messages queued or running in this session. */
  pending: number
  /** True only after the user asked for a stop and the host accepted the request. */
  stopRequested?: boolean
}
