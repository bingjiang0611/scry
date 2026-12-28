import type { McpToolDefinition } from '../tool-group'
import { SESSION_DELEGATION_LIMITS } from '../../../shared/session-delegation'
import {
  SESSION_INTERRUPT_MAX_REASON,
  SESSION_LIST_MAX_LIMIT,
  SESSION_MAX_CLIENT_REQUEST_ID,
  SESSION_MAX_MESSAGE_BYTES,
  SESSION_READ_MAX_CHARS_PER_ITEM,
  SESSION_READ_MAX_LIMIT,
  SESSION_WAIT_MAX_TIMEOUT_MS
} from './session-tool-limits'

const listSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scope: { type: 'string', enum: ['workspace', 'all'] },
    provider: { type: 'string' },
    status: { type: 'array', items: { type: 'string' }, maxItems: 8 },
    titleContains: { type: 'string', maxLength: 200 },
    cursor: { type: 'string', maxLength: 512 },
    limit: { type: 'integer', minimum: 1, maximum: SESSION_LIST_MAX_LIMIT },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const targetSchema = {
  oneOf: [{ required: ['sessionKey'] }, { required: ['taskId'] }],
  not: { required: ['taskId', 'machineId'] }
} as const

const readSchema = {
  type: 'object',
  additionalProperties: false,
  ...targetSchema,
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
    taskId: { type: 'string', minLength: 1, maxLength: 512 },
    view: { type: 'string', enum: ['turns', 'activity'] },
    afterSeq: { type: 'integer', minimum: 0 },
    beforeSeq: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: SESSION_READ_MAX_LIMIT },
    maxCharsPerItem: { type: 'integer', minimum: 1, maximum: SESSION_READ_MAX_CHARS_PER_ITEM },
    itemId: { type: 'string', maxLength: 1024 },
    textOffset: { type: 'integer', minimum: 0 },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const sendSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionKey', 'message', 'clientRequestId'],
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
    message: { type: 'string', minLength: 1, maxLength: SESSION_MAX_MESSAGE_BYTES },
    mode: { type: 'string', enum: ['auto', 'immediate', 'queue', 'steer', 'restart'] },
    clientRequestId: { type: 'string', minLength: 1, maxLength: SESSION_MAX_CLIENT_REQUEST_ID },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const waitSchema = {
  type: 'object',
  additionalProperties: false,
  ...targetSchema,
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
    taskId: { type: 'string', minLength: 1, maxLength: 512 },
    runId: { type: 'string', maxLength: 512 },
    sinceSeq: { type: 'integer', minimum: 0 },
    timeoutMs: { type: 'integer', minimum: 1, maximum: SESSION_WAIT_MAX_TIMEOUT_MS },
    until: { type: 'string', enum: ['turn_settled', 'session_idle'] },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const interruptSchema = {
  type: 'object',
  additionalProperties: false,
  ...targetSchema,
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
    taskId: { type: 'string', minLength: 1, maxLength: 512 },
    runId: { type: 'string', maxLength: 512 },
    reason: { type: 'string', maxLength: SESSION_INTERRUPT_MAX_REASON },
    scope: { type: 'string', enum: ['run', 'session'] },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const delegateSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['clientRequestId', 'task'],
  properties: {
    clientRequestId: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.clientRequestIdChars },
    task: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.taskBytes },
    title: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.titleChars },
    providerId: { type: 'string', minLength: 1, maxLength: 80 },
    agentProfileId: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.profileChars },
    model: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.modelIdChars },
        providerId: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.modelIdChars }
      }
    },
    effort: { type: 'string', minLength: 1, maxLength: SESSION_DELEGATION_LIMITS.effortChars },
    mode: { type: 'string', enum: ['async', 'wait'] }
  }
} as const

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const
// The `taskId` paths of read and wait confirm a delivered result or consume a blocker notice,
// so those tools cannot claim read-only even though their `sessionKey` path is a pure snapshot.

export const SESSION_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'scry_session_list',
    description:
      'List sessions in this workspace (or all of them) with their active run, last outcome and pending questions. Read-only, one snapshot per call. Page with `cursor` and `limit` (max 100, default 20). Set `machineId` to list sessions on another paired machine through fleet.',
    inputSchema: listSchema,
    annotations: READ_ONLY
  },
  {
    name: 'scry_session_read',
    description:
      'Read a session by `sessionKey` (optional `machineId` for another paired machine). Page turns or activity with `afterSeq`/`beforeSeq` and `limit` (max 50, default 20). Each item is limited by `maxCharsPerItem` (max 8000, default 2000). For truncated items, continue with `itemId` and `textOffset` from `nextTextOffset`. Use `taskId` alone for a local delegated task. Continue its result with `taskId` and `textOffset` from `result.nextTextOffset`. Reading a terminal result confirms that version and withdraws its queued wake. Availability does not imply a full read.',
    inputSchema: readSchema,
    annotations: WRITE
  },
  {
    name: 'scry_session_send',
    description:
      'Send a message to another session. Same-workspace collaboration is automatic within the caller’s permission tier; a rejection carries a fixed `code` and a human `message`. `clientRequestId` is the idempotency key and is required. Modes: auto (resolved by the core), immediate, queue, steer, restart. Set `machineId` to reach another paired machine through fleet; its pairing, workspace and permission boundaries still apply.',
    inputSchema: sendSchema,
    annotations: WRITE
  },
  {
    name: 'scry_session_delegate',
    description:
      'Start one independent delegated task in a new child session. Only the explicit `task` text is sent as the child first turn; parent history, summaries and native session identifiers are never copied. `clientRequestId` is the idempotency key and is required. Optional target Provider, Profile, model, effort and mode (`async` default, or `wait`). In `wait` mode the call returns the result body or blocker in `wait` while the accepted task identity stays at the top level; a timeout or lost wait returns `next: \"async\"` and an unconsumed result is delivered by wake.',
    inputSchema: delegateSchema,
    annotations: { ...WRITE, idempotentHint: true }
  },
  {
    name: 'scry_session_wait',
    description:
      'Wait by `sessionKey` (optional `machineId` for another paired machine) for a change or an `until` condition (turn_settled or session_idle). A session timeout returns `timedOut` and `next: "call_again"`. Wait by `taskId` alone for a local delegated task. A question or approval returns a `blocker`. A task timeout returns `next: "async"` for asynchronous delivery. Waiting does not read or confirm the result body.',
    inputSchema: waitSchema,
    annotations: WRITE
  },
  {
    name: 'scry_session_interrupt',
    description:
      'Interrupt one run by `sessionKey` (optional `machineId` for another paired machine), or use `scope: "session"` to stop agent-started work and clear queued agent messages. Only authorized work can be stopped. `reason` is recorded only for `sessionKey` interrupts. Use `taskId` alone to cancel a local delegated task and its subtree without touching later user turns. For compatibility, `reason` with `taskId` is schema-validated only and is never recorded, hashed, or forwarded.',
    inputSchema: interruptSchema,
    annotations: WRITE
  }
]
