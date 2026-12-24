import type { McpToolDefinition } from '../tool-group'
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

const readSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionKey'],
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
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
  required: ['sessionKey'],
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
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
  required: ['sessionKey'],
  properties: {
    sessionKey: { type: 'string', minLength: 1, maxLength: 512 },
    runId: { type: 'string', maxLength: 512 },
    reason: { type: 'string', maxLength: SESSION_INTERRUPT_MAX_REASON },
    scope: { type: 'string', enum: ['run', 'session'] },
    machineId: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const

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
      'Read one session snapshot: its turns (default) or its activity. Page with `afterSeq`/`beforeSeq` and `limit` (max 50, default 20); each item carries at most `maxCharsPerItem` characters (max 8000, default 2000). When `textTruncated` is true, call again with this item’s `itemId` and `nextTextOffset` to continue the same text. Availability is not evidence that the whole session was read. Set `machineId` for another paired machine.',
    inputSchema: readSchema,
    annotations: READ_ONLY
  },
  {
    name: 'scry_session_send',
    description:
      'Send a message to another session. Same-workspace collaboration is automatic within the caller’s permission tier; a rejection carries a fixed `code` and a human `message`. `clientRequestId` is the idempotency key and is required. Modes: auto (resolved by the core), immediate, queue, steer, restart. Set `machineId` to reach another paired machine through fleet; its pairing, workspace and permission boundaries still apply.',
    inputSchema: sendSchema,
    annotations: WRITE
  },
  {
    name: 'scry_session_wait',
    description:
      'Wait for the next change of one session instead of polling it: the call returns on the subscription edge, or with `timedOut` and `next: "call_again"` when the budget runs out. `until` can name the condition: turn_settled or session_idle. Set `machineId` to wait on another paired machine.',
    inputSchema: waitSchema,
    annotations: READ_ONLY
  },
  {
    name: 'scry_session_interrupt',
    description:
      'Interrupt one run (default) or stop the agent-started work of a whole session (`scope: "session"`, which also clears its queued agent messages). Only affects work this caller is allowed to stop. Set `machineId` to stop work on another paired machine.',
    inputSchema: interruptSchema,
    annotations: WRITE
  }
]
