import type { AgentInputAttachment } from '@shared/runtime'
import type { ProviderId } from '@shared/provider'
import type { TraceEvent } from '@shared/trace'

export interface Turn {
  runId: string
  /** Conversation ordinal of this turn; absent for a live placeholder that main has not recorded yet. */
  ordinal?: number
  /** Live run identity retained for Steer admission; history turns may omit it. */
  providerId?: ProviderId
  agentProfileId?: string
  cwd?: string
  externalSessionId?: string
  sessionId?: string
  /** Renderer-only placeholder shown while main is admitting a newly submitted run. */
  pendingStart?: boolean
  providerTurnId?: string
  forkTurnId?: string
  userText: string
  attachments?: AgentInputAttachment[]
  items: TraceEvent[]
  done: boolean
  delivery?: { status: 'unknown'; reason: string }
  error?: string
  errorHint?: string
}

export interface McpStatus {
  testing?: boolean
  ok?: boolean
  tools?: number
  toolNames?: string[]
  error?: string
  authenticating?: boolean
  authOk?: boolean
  authError?: string
}
