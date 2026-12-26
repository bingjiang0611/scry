import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { recordRunStage } from '../../main/run-stage-timing'
import type { ProviderId } from '../../shared/provider'
import type { AgentCallerIdentity, ToolGroup, ToolGroupId, ToolGroupRegistry, ToolResult } from './tool-group'
import { defaultToolGroupRegistry } from './tool-group'
import type { SessionCredentialRegistry } from './session-credential-registry'

/**
 * The daemon's one shared MCP endpoint (design §1.1). Every run uses it; each
 * Provider session carries its own credential, and the endpoint resolves that
 * credential to the session's current run on every call. It holds no tools: the
 * granted tool groups supply them.
 *
 * The endpoint must never be able to break a run. Starting it is best effort for
 * the caller (`startMcpBaseServer` rejects, the injection layer reports
 * `orchestration_unavailable`, the run continues without the tools).
 */

export const MCP_SERVER_NAME = 'scry_mcp'
/** Compatibility alias kept for two releases (design §1.2); same endpoint, same group. */
export const MCP_SERVER_ALIASES = ['scry_history'] as const

export type CallerResolution =
  | { ok: true; caller: AgentCallerIdentity; groups: readonly ToolGroupId[] }
  | { ok: false; code: 'unknown_credential' | 'expired' | 'no_active_run' | 'run_terminal' }

export type McpCallRejection =
  | 'invalid_request'
  | 'unauthorized'
  | 'unknown_tool'
  | 'rate_limited'
  | 'busy'
  | 'timeout'
  | 'orchestration_unavailable'

export interface McpBaseServerOptions {
  credentials: SessionCredentialRegistry
  /** A owns attribution: it resolves the credential to the session's active run. */
  resolveCaller(input: { credential: string; credentialHash: string }): CallerResolution
  groups?: ToolGroupRegistry
  /** Server-level request timeout. The session group allows 30 s inside it. */
  requestTimeoutMs?: number
  maxConnections?: number
  maxBodyBytes?: number
  now?: () => number
  /** Every limit hit is counted with the same `kind` the rejection reports. */
  onLimitHit?(input: { kind: McpCallRejection; reason?: string; providerId?: ProviderId; group?: ToolGroupId; runId?: string }): void
}

export interface McpBaseServer {
  /** `http://127.0.0.1:<port>/mcp` */
  url: string
  port: number
  close(): Promise<void>
  /** False once closed: the injection layer reports the tools as unavailable. */
  isAvailable(): boolean
}

interface CallBudget {
  perRun: number
  minute: number[]
}

const DEFAULT_REQUEST_TIMEOUT_MS = 35_000
const DEFAULT_MAX_CONNECTIONS = 64
const DEFAULT_MAX_BODY_BYTES = 32 * 1024
const MINUTE_MS = 60_000
const RUN_IDLE_TTL_MS = 24 * 60 * MINUTE_MS

interface RunBudget {
  lastCallAt: number
  sequence: number
  groups: Map<ToolGroupId, CallBudget>
}

function jsonRpcError(code: number, message: string, data?: Record<string, unknown>): Record<string, unknown> {
  return { code, message, ...(data ? { data } : {}) }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    const data = Buffer.from(chunk as Buffer)
    bytes += data.length
    if (bytes > limit) throw new Error('request_too_large')
    chunks.push(data)
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_request')
  return parsed as Record<string, unknown>
}

export async function startMcpBaseServer(options: McpBaseServerOptions): Promise<McpBaseServer> {
  const groups = options.groups ?? defaultToolGroupRegistry
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const now = options.now ?? (() => Date.now())
  const onLimitHit = options.onLimitHit ?? (() => {})
  const budgets = new Map<string, RunBudget>()
  let nextSweepAt = 0
  const sweepBudgets = () => {
    const at = now()
    for (const [runId, budget] of budgets) {
      if (at - budget.lastCallAt >= RUN_IDLE_TTL_MS) budgets.delete(runId)
    }
    nextSweepAt = at + MINUTE_MS
  }
  const running = new Map<ToolGroupId, number>()
  let closed = false
  let host = ''

  const limit = (input: Parameters<NonNullable<McpBaseServerOptions['onLimitHit']>>[0]): void => {
    onLimitHit(input)
  }

  const authorize = (credential: string): { ok: true; caller: AgentCallerIdentity; hash: string; granted: readonly ToolGroupId[] } | { ok: false; code: string } => {
    const credentialHash = createHash('sha256').update(credential).digest('hex')
    const resolution = options.resolveCaller({ credential, credentialHash })
    if (!resolution.ok) return { ok: false, code: resolution.code }
    return { ok: true, caller: resolution.caller, hash: credentialHash, granted: resolution.groups }
  }

  const bearer = (request: IncomingMessage): string | undefined => {
    const header = request.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined
    const value = header.slice('Bearer '.length).trim()
    return value === '' ? undefined : value
  }

  const hashEqual = (expected: string, actual: string): boolean => {
    const left = Buffer.from(expected, 'hex')
    const right = Buffer.from(actual, 'hex')
    return left.length === right.length && timingSafeEqual(left, right)
  }

  const takeBudget = (caller: AgentCallerIdentity, group: ToolGroup): { ok: true; seq: number } | { ok: false; kind: McpCallRejection } => {
    const at = now()
    if (at >= nextSweepAt) sweepBudgets()
    const runBudget: RunBudget = budgets.get(caller.runId) ?? { lastCallAt: at, sequence: 0, groups: new Map() }
    runBudget.lastCallAt = at
    const budget = runBudget.groups.get(group.id) ?? { perRun: 0, minute: [] }
    budget.minute = budget.minute.filter((stamp) => at - stamp < MINUTE_MS)
    if (budget.perRun >= group.limits.perRun) {
      limit({ kind: 'rate_limited', providerId: caller.providerId, group: group.id, runId: caller.runId })
      return { ok: false, kind: 'rate_limited' }
    }
    if (budget.minute.length >= group.limits.perMinute) {
      limit({ kind: 'rate_limited', providerId: caller.providerId, group: group.id, runId: caller.runId })
      return { ok: false, kind: 'rate_limited' }
    }
    if ((running.get(group.id) ?? 0) >= group.limits.maxConcurrent) {
      limit({ kind: 'busy', providerId: caller.providerId, group: group.id, runId: caller.runId })
      return { ok: false, kind: 'busy' }
    }
    budget.perRun++
    budget.minute.push(at)
    runBudget.groups.set(group.id, budget)
    budgets.set(caller.runId, runBudget)
    return { ok: true, seq: ++runBudget.sequence }
  }

  const callTool = async (
    caller: AgentCallerIdentity,
    granted: readonly ToolGroupId[],
    params: Record<string, unknown>,
    requestSignal?: AbortSignal
  ): Promise<ToolResult> => {
    const name = params.name
    if (typeof name !== 'string') throw new Error('unknown_tool')
    const served = groups.for({ granted, providerId: caller.providerId })
    const group = served.find((candidate) => candidate.tools.some((tool) => tool.name === name))
    if (!group) {
      limit({ kind: 'unknown_tool', providerId: caller.providerId, runId: caller.runId })
      throw new Error('unknown_tool')
    }
    const budgeted = takeBudget(caller, group)
    if (!budgeted.ok) throw new Error(budgeted.kind)
    running.set(group.id, (running.get(group.id) ?? 0) + 1)
    const cancellation = new AbortController()
    const forwardAbort = (): void => cancellation.abort()
    if (requestSignal?.aborted) cancellation.abort()
    else requestSignal?.addEventListener('abort', forwardAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const args = params.arguments ?? {}
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          cancellation.abort()
          reject(new Error('timeout'))
        }, group.limits.timeoutMs)
        timer.unref?.()
      })
      return await Promise.race([
        group.handle({ caller, granted, group: group.id, tool: name, args, seq: budgeted.seq, signal: cancellation.signal }),
        timeout
      ])
    } finally {
      requestSignal?.removeEventListener('abort', forwardAbort)
      clearTimeout(timer)
      running.set(group.id, Math.max(0, (running.get(group.id) ?? 1) - 1))
    }
  }

  const answer = async (
    body: Record<string, unknown>,
    credential: string,
    requestSignal?: AbortSignal
  ): Promise<{ status: number; payload?: Record<string, unknown> }> => {
    if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return { status: 200, payload: { jsonrpc: '2.0', id: null, error: jsonRpcError(-32600, 'Invalid Request', { code: 'invalid_request' }) } }
    }
    const id = body.id ?? null
    if (body.id === undefined) {
      // No client notifications are defined yet; accepting them keeps the handshake working.
      return { status: 202 }
    }
    const authorized = authorize(credential)
    if (!authorized.ok) {
      limit({ kind: 'unauthorized', reason: authorized.code })
      return { status: 401 }
    }
    const { caller, hash, granted } = authorized
    if (body.method === 'initialize') {
      // W33-D: the endpoint's own receipt, so a Provider's launch can be split from the
      // model's first token: CLI-side connect, tool-list transfer, and prefill are separate.
      recordRunStage(caller.runId, 'mcpInitialize')
      return { status: 200, payload: { jsonrpc: '2.0', id, result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: '1' },
        instructions: `Session-scoped Scry tools. Aliases: ${MCP_SERVER_ALIASES.join(', ')}.`
      } } }
    }
    if (body.method === 'ping') return { status: 200, payload: { jsonrpc: '2.0', id, result: {} } }
    if (body.method === 'tools/list') {
      recordRunStage(caller.runId, 'mcpToolsList')
      const tools = groups.for({ granted, providerId: caller.providerId }).flatMap((group) =>
        group.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          _meta: { group: group.id, schemaVersion: group.schemaVersion, readOnly: group.access === 'read' }
        })))
      return { status: 200, payload: { jsonrpc: '2.0', id, result: { tools } } }
    }
    if (body.method === 'tools/call') {
      const params = body.params
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return { status: 200, payload: { jsonrpc: '2.0', id, error: jsonRpcError(-32602, 'Invalid params', { code: 'invalid_request' }) } }
      }
      try {
        const result = await callTool(caller, granted, params as Record<string, unknown>, requestSignal)
        return { status: 200, payload: { jsonrpc: '2.0', id, result } }
      } catch (error) {
        const code = error instanceof Error ? error.message : 'invalid_request'
        const rejection: McpCallRejection = code === 'timeout' || code === 'busy' || code === 'rate_limited' || code === 'unknown_tool'
          ? code
          : 'invalid_request'
        return { status: 200, payload: { jsonrpc: '2.0', id, error: jsonRpcError(-32000, rejection, { code: rejection }) } }
      }
    }
    void hash
    return { status: 200, payload: { jsonrpc: '2.0', id, error: jsonRpcError(-32601, 'Method not found', { code: 'invalid_request' }) } }
  }

  const server = createServer({ maxHeaderSize: 4096, requestTimeout: requestTimeoutMs }, (request, response) => {
    void handle(request, response)
  })

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const reject = (status: number): void => { response.writeHead(status).end() }
    if (closed) return reject(503)
    const credential = bearer(request)
    if (request.headers.host !== host || request.headers.origin !== undefined || !credential) return reject(403)
    const credentialHash = createHash('sha256').update(credential).digest('hex')
    const stored = options.credentials.resolve(credential)
    if (!stored || !hashEqual(stored.credentialHash, credentialHash)) {
      const peeked = options.credentials.peek(credential)
      limit({ kind: 'unauthorized', reason: peeked?.expired ? 'expired' : 'unknown_credential' })
      return reject(401)
    }
    if (request.method !== 'POST' || request.url !== '/mcp') return reject(405)
    const cancellation = new AbortController()
    // An interrupted caller or a closed connection must cancel the handler's wait, not leave it
    // racing to claim a result nobody can receive. A finished response never aborts the call.
    const abortOnClose = (): void => { if (!response.writableEnded) cancellation.abort() }
    request.once('aborted', abortOnClose)
    response.once('close', abortOnClose)
    try {
      let body: Record<string, unknown>
      try {
        body = await readBody(request, maxBodyBytes)
      } catch (error) {
        if (response.destroyed) return
        const tooLarge = error instanceof Error && error.message === 'request_too_large'
        response.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: jsonRpcError(-32600, 'Invalid Request', { code: 'invalid_request' }) }))
        return
      }
      if (response.destroyed) return
      const answerResult = await answer(body, credential, cancellation.signal)
      if (response.destroyed) return
      if (!answerResult.payload) {
        response.writeHead(answerResult.status).end()
        return
      }
      response.writeHead(answerResult.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answerResult.payload))
    } finally {
      request.off('aborted', abortOnClose)
      response.off('close', abortOnClose)
    }
  }

  server.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS
  server.maxHeadersCount = 16
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('MCP base server did not bind a TCP port')
  }
  host = `127.0.0.1:${address.port}`
  const budgetSweep = setInterval(sweepBudgets, MINUTE_MS)
  budgetSweep.unref()
  let closing: Promise<void> | undefined
  return {
    url: `http://${host}/mcp`,
    port: address.port,
    isAvailable: () => !closed,
    close: () => {
      if (!closing) {
        closed = true
        clearInterval(budgetSweep)
        budgets.clear()
        running.clear()
        closing = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
        server.closeAllConnections()
      }
      return closing
    }
  }
}
