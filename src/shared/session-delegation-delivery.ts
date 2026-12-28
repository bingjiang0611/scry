export type DelegationTaskStatus =
  | 'waiting'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'stopped'
  | 'taken_over'
  | 'revoked'

export type DelegationMode = 'async' | 'wait'

export type DelegationTaskOutcome = 'completed' | 'failed' | 'unknown' | 'stopped'

export interface DelegationResultDelivery {
  state: 'pending' | 'delivered' | 'confirmed' | 'revoked'
  wakeRunId?: string
}

export interface DelegationResultView {
  runId: string
  version: number
  outcome: DelegationTaskOutcome
  text?: string
  textTruncated?: boolean
  nextTextOffset?: number | null
  unavailableReason?: string
  delivery: DelegationResultDelivery
}

export interface DelegationBlockerView {
  kind: 'question' | 'approval' | 'message_approval'
  questionId?: string
  requestId?: string
  runId?: string
  canAnswer: false
  hint: string
}

export interface DelegationTaskView {
  taskId: string
  parentRunId: string
  parentSessionKey: string | null
  sessionKey: string | null
  title: string | null
  status: DelegationTaskStatus
  activeRunIds: string[]
  waitingFor: 'none' | 'work' | 'background'
  backgroundActive: number
  result?: DelegationResultView
  blocker?: DelegationBlockerView
}

export interface DelegationReadResult {
  task: DelegationTaskView
  result?: DelegationResultView
  confirmed: boolean
  alreadyConfirmed?: boolean
  wakeStarted?: boolean
  wakeRunId?: string
}

export interface DelegationWaitResult {
  task: DelegationTaskView
  timedOut: boolean
  aborted?: boolean
  reason?: string
  next: 'read_result' | 'handle_blocker' | 'end_turn' | 'async'
  wakeRunId?: string
}

export interface DelegationWaitAndReadResult {
  task: DelegationTaskView
  result?: DelegationResultView
  blocker?: DelegationBlockerView
  timedOut: boolean
  aborted?: boolean
  next: 'end_turn' | 'async'
  wakeRunId?: string
  confirmed?: boolean
  alreadyConfirmed?: boolean
  wakeStarted?: boolean
}

export interface DelegationWaitPendingResult {
  stage: 'accepted'
  timedOut: false
  next: 'async'
  reason: 'creation_pending'
}
