import type { SessionMessageMode, ToolGroupId } from '../../../shared/session-messaging'
import type { ToolCallContext, ToolGroup, ToolResult } from '../tool-group'
import { fleetFailure, parseFleetToolRequest } from './fleet'
import { toolError, toolText } from './tool-result'
import type {
  SessionGroupDeps,
  SessionReadItem,
  SessionReadItemRow,
  SessionReadPage,
  SessionScope,
  SessionView,
  SessionWaitState,
  SessionWaitUntil
} from './session-ports'
import { parseItemId, sessionItemId, sliceItemText } from './session-text'
import { SESSION_TOOLS } from './session-tools'
import {
  SESSION_GROUP_SCHEMA_VERSION,
  SESSION_INTERRUPT_MAX_REASON,
  SESSION_LIST_DEFAULT_LIMIT,
  SESSION_LIST_MAX_LIMIT,
  SESSION_MAX_CLIENT_REQUEST_ID,
  SESSION_MAX_MESSAGE_BYTES,
  SESSION_READ_DEFAULT_CHARS_PER_ITEM,
  SESSION_READ_DEFAULT_LIMIT,
  SESSION_READ_MAX_CHARS_PER_ITEM,
  SESSION_READ_MAX_LIMIT,
  SESSION_READ_PAGE_CHARS,
  SESSION_WAIT_DEFAULT_TIMEOUT_MS,
  SESSION_WAIT_MAX_TIMEOUT_MS
} from './session-tool-limits'

export * from './session-ports'
export * from './session-tool-limits'
export { SESSION_TOOLS } from './session-tools'
export { parseItemId, sessionItemId, sliceItemText } from './session-text'

export const SESSION_GROUP_ID: ToolGroupId = 'session'

type Args = Record<string, unknown>

function argsObject(value: unknown): Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('arguments must be an object')
  return value as Args
}

function stringArg(args: Args, key: string, maxLength: number, required = false): string | undefined {
  const value = args[key]
  if (value === undefined) {
    if (required) throw new Error(`${key} is required`)
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`${key} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

function intArg(args: Args, key: string, min: number, max: number): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`)
  }
  return value
}

function unknownKeys(args: Args, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key))
  if (extra.length > 0) throw new Error(`unknown argument: ${extra.join(', ')}`)
}

function isLive(lifecycle: string): boolean {
  return lifecycle === 'dispatched' || lifecycle === 'recorded' || lifecycle === 'running'
}

function conditionMet(state: SessionWaitState, until: SessionWaitUntil | undefined, runId: string | undefined): boolean {
  if (until === 'session_idle') return state.activeRunId === null && state.pendingQuestions === 0
  if (until === 'turn_settled') {
    // A session has one active run: once the named run is no longer it, that run has ended.
    if (runId !== undefined) return state.runId !== runId || !isLive(state.lifecycle)
    return !isLive(state.lifecycle) && state.pendingQuestions === 0
  }
  return true
}

function pageItems(items: readonly SessionReadItemRow[], maxCharsPerItem: number): SessionReadItem[] {
  let budget = SESSION_READ_PAGE_CHARS
  return items.map((item) => {
    const allowance = Math.max(0, Math.min(maxCharsPerItem, budget))
    const sliced = sliceItemText(item.text, 0, allowance)
    budget -= sliced.text.length
    const { sessionKey, ...rest } = item
    return {
      ...rest,
      itemId: sessionItemId(sessionKey, item.seq),
      text: sliced.text,
      textTruncated: sliced.nextTextOffset !== null,
      nextTextOffset: sliced.nextTextOffset
    }
  })
}

function firstPageItem(page: SessionReadPage | undefined): SessionReadPage['session'] | null {
  return page ? { ...page.session } : null
}

export function createSessionToolGroup(deps: SessionGroupDeps): ToolGroup {
  const now = deps.now ?? (() => Date.now())

  async function list(call: ToolCallContext): Promise<ToolResult> {
    const args = argsObject(call.args)
    unknownKeys(args, ['scope', 'provider', 'status', 'titleContains', 'cursor', 'limit', 'machineId'])
    const scope = stringArg(args, 'scope', 16)
    if (scope !== undefined && scope !== 'workspace' && scope !== 'all') return toolError('invalid_request', 'scope must be workspace or all')
    const provider = stringArg(args, 'provider', 64)
    const titleContains = stringArg(args, 'titleContains', 200)
    const cursor = stringArg(args, 'cursor', 512)
    const status = args.status
    if (
      status !== undefined &&
      (!Array.isArray(status) || status.length > 8 || status.some((value) => typeof value !== 'string' || value.length === 0 || value.length > 64))
    ) {
      return toolError('invalid_request', 'status must be an array of at most 8 non-empty strings')
    }
    const limit = intArg(args, 'limit', 1, SESSION_LIST_MAX_LIMIT) ?? SESSION_LIST_DEFAULT_LIMIT
    const machineId = stringArg(args, 'machineId', 128)
    if (machineId !== undefined) {
      const parsed = parseFleetToolRequest<'session.list'>({
        op: 'session.list',
        machineId,
        scope: scope ?? 'workspace',
        ...(provider !== undefined ? { provider } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(titleContains !== undefined ? { titleContains } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        limit
      })
      if (!parsed.ok) return parsed.result
      const port = deps.fleetPortForCaller?.(call.caller)
      if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
      try {
        const result = await port.request(parsed.request)
        const value: unknown = result
        if (!value || typeof value !== 'object' || !Array.isArray(result.sessions)) {
          return toolError('outcome_unknown', 'fleet session.list returned no session page')
        }
        return toolText(result)
      } catch (error) {
        return fleetFailure(error, 'fleet session.list failed')
      }
    }
    const page = deps.source.listSessions({
      scope: (scope as SessionScope | undefined) ?? 'workspace',
      callerSessionKey: call.caller.sessionKey,
      ...(provider !== undefined ? { provider } : {}),
      status: (status as string[] | undefined) ?? [],
      ...(titleContains !== undefined ? { titleContains } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      limit
    })
    return toolText({ ...page, requests: deps.requests?.(call.caller.sessionKey) })
  }

  async function read(call: ToolCallContext): Promise<ToolResult> {
    const args = argsObject(call.args)
    const callerSessionKey = call.caller.sessionKey
    unknownKeys(args, ['sessionKey', 'view', 'afterSeq', 'beforeSeq', 'limit', 'maxCharsPerItem', 'itemId', 'textOffset', 'machineId'])
    const sessionKey = stringArg(args, 'sessionKey', 512, true) as string
    const view = stringArg(args, 'view', 16)
    if (view !== undefined && view !== 'turns' && view !== 'activity') return toolError('invalid_request', 'view must be turns or activity')
    const afterSeq = intArg(args, 'afterSeq', 0, Number.MAX_SAFE_INTEGER)
    const beforeSeq = intArg(args, 'beforeSeq', 0, Number.MAX_SAFE_INTEGER)
    if (afterSeq !== undefined && beforeSeq !== undefined) return toolError('invalid_request', 'afterSeq and beforeSeq are exclusive')
    const limit = intArg(args, 'limit', 1, SESSION_READ_MAX_LIMIT) ?? SESSION_READ_DEFAULT_LIMIT
    const maxCharsPerItem =
      intArg(args, 'maxCharsPerItem', 1, SESSION_READ_MAX_CHARS_PER_ITEM) ?? SESSION_READ_DEFAULT_CHARS_PER_ITEM
    const itemId = stringArg(args, 'itemId', 1024)
    const textOffset = intArg(args, 'textOffset', 0, Number.MAX_SAFE_INTEGER)
    if (textOffset !== undefined && itemId === undefined) return toolError('invalid_request', 'textOffset requires itemId')
    const machineId = stringArg(args, 'machineId', 128)

    if (machineId !== undefined) {
      const parsed = parseFleetToolRequest<'session.read'>({
        op: 'session.read',
        sessionKey,
        machineId,
        view: view ?? 'turns',
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        limit,
        maxCharsPerItem,
        ...(itemId !== undefined ? { itemId } : {}),
        ...(textOffset !== undefined ? { textOffset } : {})
      })
      if (!parsed.ok) return parsed.result
      const port = deps.fleetPortForCaller?.(call.caller)
      if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
      try {
        const result = await port.request(parsed.request)
        const value: unknown = result
        if (!value || typeof value !== 'object' || !result.session || !Array.isArray(result.items)) {
          return toolError('outcome_unknown', 'fleet session.read returned no session page')
        }
        return toolText(result)
      } catch (error) {
        return fleetFailure(error, 'fleet session.read failed')
      }
    }

    if (itemId !== undefined) {
      const seq = parseItemId(itemId, sessionKey)
      if (seq === undefined) return toolError('invalid_request', 'itemId does not belong to this session')
      const item = deps.source.readItem({ callerSessionKey, sessionKey, itemId, limit: maxCharsPerItem })
      if (!item) return toolError('session_not_found', 'this item is no longer in the snapshot')
      const sliced = sliceItemText(item.text, textOffset ?? 0, maxCharsPerItem)
      const { sessionKey: _sessionKey, ...rest } = item
      const context = deps.source.readSession({ callerSessionKey, sessionKey, view: 'turns', limit: 1, maxCharsPerItem })
      return toolText({
        requests: deps.requests?.(call.caller.sessionKey, sessionKey),
        session: firstPageItem(context),
        items: [
          {
            ...rest,
            itemId,
            text: sliced.text,
            textTruncated: sliced.nextTextOffset !== null,
            nextTextOffset: sliced.nextTextOffset
          }
        ],
        nextSeq: seq,
        hasMore: sliced.nextTextOffset !== null
      })
    }

    const page = deps.source.readSession({
      callerSessionKey,
      sessionKey,
      view: (view as SessionView | undefined) ?? 'turns',
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      limit,
      maxCharsPerItem
    })
    if (!page) return toolError('session_not_found', 'no session matches this key')
    return toolText({ ...page, items: pageItems(page.items, maxCharsPerItem), requests: deps.requests?.(call.caller.sessionKey, sessionKey) })
  }

  async function send(call: ToolCallContext): Promise<ToolResult> {
    const args = argsObject(call.args)
    unknownKeys(args, ['sessionKey', 'message', 'mode', 'clientRequestId', 'machineId'])
    const targetSessionKey = stringArg(args, 'sessionKey', 512, true) as string
    const message = stringArg(args, 'message', SESSION_MAX_MESSAGE_BYTES, true) as string
    if (Buffer.byteLength(message, 'utf8') > SESSION_MAX_MESSAGE_BYTES) {
      return toolError('invalid_request', 'message exceeds the 16 KiB payload limit')
    }
    const clientRequestId = stringArg(args, 'clientRequestId', SESSION_MAX_CLIENT_REQUEST_ID, true) as string
    const mode = stringArg(args, 'mode', 16)
    const modes: readonly SessionMessageMode[] = ['auto', 'immediate', 'queue', 'steer', 'restart']
    if (mode !== undefined && !modes.includes(mode as SessionMessageMode)) return toolError('invalid_request', 'unknown mode')
    const machineId = stringArg(args, 'machineId', 128)
    if (machineId !== undefined) {
      const parsed = parseFleetToolRequest<'session.send'>({
        op: 'session.send',
        sessionKey: targetSessionKey,
        machineId,
        message,
        ...(mode !== undefined ? { mode: mode as SessionMessageMode } : {}),
        clientRequestId
      })
      if (!parsed.ok) return parsed.result
      const port = deps.fleetPortForCaller?.(call.caller)
      if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
      try {
        const result = await port.request(parsed.request)
        const value: unknown = result
        if (!value || typeof value !== 'object') {
          return toolError('outcome_unknown', 'fleet session.send returned no result')
        }
        if (result.status === 'rejected') {
          return toolError(result.code, result.message, result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {})
        }
        if (result.status === 'accepted' || result.status === 'awaiting_approval') return toolText(result)
        return toolError('outcome_unknown', 'session message outcome is unknown')
      } catch (error) {
        return fleetFailure(error, 'fleet session.send failed')
      }
    }
    const result = await deps.commands.send({
      caller: call.caller,
      request: {
        targetSessionKey,
        message,
        ...(mode !== undefined ? { mode: mode as SessionMessageMode } : {}),
        clientRequestId
      }
    })
    return result.status !== 'rejected'
      ? toolText(result)
      : toolError(result.code, result.message, result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {})
  }

  async function wait(call: ToolCallContext): Promise<ToolResult> {
    const args = argsObject(call.args)
    unknownKeys(args, ['sessionKey', 'runId', 'sinceSeq', 'timeoutMs', 'until', 'machineId'])
    const sessionKey = stringArg(args, 'sessionKey', 512, true) as string
    const runId = stringArg(args, 'runId', 512)
    const sinceSeq = intArg(args, 'sinceSeq', 0, Number.MAX_SAFE_INTEGER)
    const timeoutMs = intArg(args, 'timeoutMs', 1, SESSION_WAIT_MAX_TIMEOUT_MS) ?? SESSION_WAIT_DEFAULT_TIMEOUT_MS
    const until = stringArg(args, 'until', 32)
    if (until !== undefined && until !== 'turn_settled' && until !== 'session_idle') {
      return toolError('invalid_request', 'until must be turn_settled or session_idle')
    }
    const machineId = stringArg(args, 'machineId', 128)
    if (machineId !== undefined) {
      const parsed = parseFleetToolRequest<'session.wait'>({
        op: 'session.wait',
        sessionKey,
        machineId,
        ...(runId !== undefined ? { runId } : {}),
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        timeoutMs,
        ...(until !== undefined ? { until: until as 'turn_settled' | 'session_idle' } : {})
      })
      if (!parsed.ok) return parsed.result
      const port = deps.fleetPortForCaller?.(call.caller)
      if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
      try {
        const result = await port.request(parsed.request)
        const value: unknown = result
        if (
          !value ||
          typeof value !== 'object' ||
          typeof result.timedOut !== 'boolean' ||
          (result.next !== 'end_turn' && result.next !== 'call_again')
        ) {
          return toolError('outcome_unknown', 'fleet session.wait returned no wait state')
        }
        return toolText(result)
      } catch (error) {
        return fleetFailure(error, 'fleet session.wait failed')
      }
    }
    const startSeq = sinceSeq ?? deps.source.commitSeq()
    const deadline = now() + timeoutMs
    for (;;) {
      const state = deps.source.readState(sessionKey, call.caller.sessionKey)
      if (!state) return toolError('session_not_found', 'no session matches this key')
      const changed = state.seq > startSeq
      if (changed && conditionMet(state, until as SessionWaitUntil | undefined, runId)) {
        return toolText({ ...state, timedOut: false, next: 'end_turn' })
      }
      const remaining = deadline - now()
      // A timeout is not the condition the caller asked about. Even when the version moved, an
      // unobserved condition must not end the caller's turn: it says call_again (§7).
      if (remaining <= 0) return toolText({ ...state, timedOut: true, next: 'call_again' })
      await deps.source.waitForChange(remaining)
    }
  }

  async function interrupt(call: ToolCallContext): Promise<ToolResult> {
    const args = argsObject(call.args)
    unknownKeys(args, ['sessionKey', 'runId', 'reason', 'scope', 'machineId'])
    const sessionKey = stringArg(args, 'sessionKey', 512, true) as string
    const runId = stringArg(args, 'runId', 512)
    const reason = stringArg(args, 'reason', SESSION_INTERRUPT_MAX_REASON)
    const scope = stringArg(args, 'scope', 16)
    if (scope !== undefined && scope !== 'run' && scope !== 'session') return toolError('invalid_request', 'scope must be run or session')
    const machineId = stringArg(args, 'machineId', 128)
    if (machineId !== undefined) {
      const parsed = parseFleetToolRequest<'session.interrupt'>({
        op: 'session.interrupt',
        sessionKey,
        machineId,
        ...(runId !== undefined ? { runId } : {}),
        ...(reason !== undefined ? { reason } : {}),
        scope: (scope as 'run' | 'session' | undefined) ?? 'run'
      })
      if (!parsed.ok) return parsed.result
      const port = deps.fleetPortForCaller?.(call.caller)
      if (!port) return toolError('fleet_unavailable', 'fleet tools are not available to this caller')
      try {
        const result = await port.request(parsed.request)
        const value: unknown = result
        if (!value || typeof value !== 'object' || result.status !== 'accepted') {
          return toolError('outcome_unknown', 'session interrupt was not confirmed')
        }
        return toolText(result)
      } catch (error) {
        return fleetFailure(error, 'fleet session.interrupt failed')
      }
    }
    const reply = await deps.commands.interrupt({
      caller: call.caller,
      sessionKey,
      ...(runId !== undefined ? { runId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      scope: (scope as 'run' | 'session' | undefined) ?? 'run'
    })
    return reply.status === 'accepted' ? toolText(reply.result) : toolError(reply.code, reply.message)
  }

  return {
    id: SESSION_GROUP_ID,
    schemaVersion: SESSION_GROUP_SCHEMA_VERSION,
    access: 'write',
    tools: SESSION_TOOLS,
    limits: {
      perRun: 600,
      perMinute: 120,
      maxConcurrent: 4,
      timeoutMs: 30_000
    },
    providers: {},
    async handle(call: ToolCallContext): Promise<ToolResult> {
      try {
        if (call.tool === 'scry_session_list') return await list(call)
        if (call.tool === 'scry_session_read') return await read(call)
        if (call.tool === 'scry_session_send') return await send(call)
        if (call.tool === 'scry_session_wait') return await wait(call)
        if (call.tool === 'scry_session_interrupt') return await interrupt(call)
        return toolError('invalid_request', `unknown tool: ${call.tool}`)
      } catch (error) {
        return toolError('invalid_request', error instanceof Error ? error.message : 'invalid arguments')
      }
    }
  }
}
