import { randomUUID } from 'node:crypto'
import {
  parseFleetRequest,
  FLEET_SCHEMA_VERSION,
  type FleetOrigin,
  type FleetPort,
  type FleetRequest,
  type FleetResult,
  type FleetSurface,
  type Schedule
} from '../shared/fleet'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import {
  authorizeFleetRequest,
  createForwardedAuthority,
  filterFleetResultForAuthority,
  fleetNotificationTargetVisible,
  forwardedCallerFromAuthority,
  validFleetAuthority,
  fleetCapabilityForRequest,
  fleetRequestScheduleId,
  fleetRequestSessionKey,
  workspaceRefsForSchedule,
  type FleetCallerAuthority,
  type FleetCallerWorkspace,
  type FleetForwardedCaller,
  type FleetScheduleTarget,
  type FleetSessionTarget
} from './fleet-policy'

// The daemon business router owns the one FleetPort surface (desktop, paired
// iPhone, active MCP caller) and the one authenticated fleetPeer RPC channel.
// Everything below the transport edge is a narrow module seam: machines owns
// machine.*, store owns sync.*, quorum owns claim.*, scheduler owns schedule.*
// and notification.*, and the local executor owns session.*.

export interface FleetTransportPeer {
  readonly id: string
  readonly label: string
  readonly online: boolean
}

export interface FleetTransport {
  readonly localId: string
  peers(): readonly FleetTransportPeer[]
  call(peerId: string, request: unknown): Promise<unknown>
  handle(handler: (peerId: string, request: unknown) => Promise<unknown>): void
  close(): void
}

export interface FleetPeerIdentity {
  readonly id: string
  readonly label: string | null
}

export interface FleetCallContext {
  readonly source: 'local' | 'peer'
  readonly authority: FleetCallerAuthority
  readonly origin: FleetOrigin
  readonly localId: string
  readonly peerId?: string
  readonly proxy?: FleetProxyIdentity
}

/** Trusted proxy identity rebuilt by the router from the authenticated fleetPeer and its caller ceiling. */
export interface FleetProxyIdentity {
  readonly peerId: string
  readonly surface: FleetSurface
  readonly origin: FleetOrigin
  readonly hop: number
  readonly workspace?: FleetCallerWorkspace
  readonly grantId?: string
}

export interface FleetMachinesModule {
  handle(request: FleetRequest, context: FleetCallContext): Promise<unknown>
  /** machine.* RPC from an authenticated fleetPeer (module-level, no proxied caller). */
  handlePeer(peer: FleetPeerIdentity, request: unknown): Promise<unknown>
}

export interface FleetSyncModule {
  /** sync.* RPC from an authenticated fleetPeer. */
  handlePeer(peer: FleetPeerIdentity, request: unknown): Promise<unknown>
}

export interface FleetQuorumModule {
  /** claim.* RPC from an authenticated fleetPeer. */
  handlePeer(peer: FleetPeerIdentity, request: unknown): Promise<unknown>
  /** Execution right held locally for a schedule (or one of its runs); null when absent or revoked. */
  executionRight(input: { scheduleId: string; runId?: string; machineId: string }): Promise<FleetExecutionRight | null>
}

export interface FleetExecutionRight {
  scheduleId: string
  runId: string | null
  machineId: string
  revision: number
  grantedAt: number
  expiresAt: number | null
  /** Owner peer that granted the right; when present the request must come from it. */
  peerId?: string
}

export interface FleetSyncedPlan extends Pick<Schedule, 'id' | 'revision' | 'state' | 'workspace'> {
  schedule: Schedule
  complete: boolean
  syncedAt: number
  sourceMachineId: string
}

export interface FleetPlanSource {
  /** Complete locally synced plan for cross-machine execution checks; null when absent or partial. */
  localPlan(scheduleId: string): Promise<FleetSyncedPlan | null>
}

export interface FleetSchedulerModule {
  handle(request: FleetRequest, context: FleetCallContext): Promise<unknown>
}

export interface FleetLocalExecutorModule {
  handle(request: FleetRequest, context: FleetCallContext): Promise<unknown>
}

export interface FleetNotificationLookup {
  scheduleId: string | null
  sessionKey: string | null
}

export interface FleetRuntimePeerModule {
  /** Narrow internal launch RPC from an authenticated fleetPeer; payload is validated locally. */
  handlePeer(peer: FleetPeerIdentity, op: string, payload: unknown): Promise<unknown>
}

export interface FleetCallerSource {
  /** Re-resolved on every call so revocation or a terminal run takes effect immediately. */
  resolve(): Promise<FleetCallerAuthority | null>
}

export interface FleetRouterDeps {
  transport: FleetTransport
  machines: FleetMachinesModule
  sync: FleetSyncModule
  quorum: FleetQuorumModule
  runtime?: FleetRuntimePeerModule
  plans: FleetPlanSource
  scheduler: FleetSchedulerModule
  executor: FleetLocalExecutorModule
  lookupSession?(sessionKey: string): Promise<FleetSessionTarget | null>
  lookupSchedule?(scheduleId: string): Promise<FleetScheduleTarget | null>
  lookupNotification?(id: string): Promise<FleetNotificationLookup | null>
  resolveSessionMachine?(sessionKey: string): Promise<string | null>
  /** Maps a forwarded MCP workspace to the local canonical workspace and local key before authorization. */
  mapForwardedWorkspace?(workspace: FleetCallerWorkspace): Promise<FleetCallerWorkspace | null> | FleetCallerWorkspace | null
  trustPeer?(peerId: string): FleetPeerIdentity | null
  now?: () => number
}

export type FleetRouterErrorCode =
  | 'unauthorized'
  | 'capability_denied'
  | 'workspace_not_allowed'
  | 'machine_not_paired'
  | 'target_not_allowed'
  | 'hop_limit_exceeded'
  | 'loop_detected'
  | 'invalid_authority'
  | 'invalid_request'
  | 'unknown_op'
  | 'forbidden'
  | 'not_local'
  | 'peer_unauthorized'
  | 'machine_unavailable'
  | 'plan_missing'
  | 'schedule_inactive'
  | 'execution_right_missing'
  | 'execution_right_expired'
  | 'outcome_unknown'
  | 'transport_failed'
  | 'invalid_reply'
  | 'handler_failed'
  | (string & {})

export class FleetRouterError extends Error {
  readonly code: FleetRouterErrorCode
  readonly outcomeUnknown: boolean

  constructor(code: FleetRouterErrorCode, message: string, options: { outcomeUnknown?: boolean } = {}) {
    super(message)
    this.name = 'FleetRouterError'
    this.code = code
    this.outcomeUnknown = options.outcomeUnknown === true
  }
}

export function isFleetRouterError(value: unknown): value is FleetRouterError {
  return value instanceof FleetRouterError
}

export function isFleetOutcomeUnknown(value: unknown): boolean {
  return value instanceof FleetRouterError && value.outcomeUnknown
}

export interface FleetRouter {
  readonly localId: string
  portFor(source: FleetCallerSource): FleetPort
  /** Outbound RPC for sibling modules (sync/claim/machine queries and cross-machine schedule control). */
  callPeer(peerId: string, request: FleetPeerCallRequest): Promise<unknown>
  peers(): readonly FleetTransportPeer[]
  close(): void
}

export interface FleetPeerCallRequest {
  op: string
  payload: unknown
  /** Required for session./schedule./notification. RPC; forbidden for machine./sync./claim. */
  authority?: FleetCallerAuthority
  /** Marks a write whose transport loss leaves the remote outcome unknown. */
  unknownOnFailure?: boolean
  idempotencyKey?: string
}

const ENVELOPE_KIND = 'fleet.rpc'
const REPLY_KIND = 'fleet.rpc.reply'
const ENVELOPE_VERSION = FLEET_SCHEMA_VERSION
const MAX_ID = 128
const MAX_OP = 128
const MAX_MESSAGE = 500
const INTERNAL_PREFIXES = ['machine', 'sync', 'claim', 'runtime'] as const
const RUNTIME_OPS = new Set(['runtime.launch.start', 'runtime.launch.recheck', 'runtime.launch.stop'])
const PROXY_PREFIXES = ['session', 'schedule', 'notification'] as const
const SAFE_OP = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_]+)+$/
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/

export interface FleetRpcEnvelope {
  kind: typeof ENVELOPE_KIND
  version: typeof ENVELOPE_VERSION
  id: string
  op: string
  payload: unknown
  proxy?: FleetForwardedCaller
}

type FleetRpcReply =
  | { kind: typeof REPLY_KIND; version: typeof ENVELOPE_VERSION; id: string; ok: true; result: unknown }
  | {
      kind: typeof REPLY_KIND
      version: typeof ENVELOPE_VERSION
      id: string
      ok: false
      error: { code: string; message: string; unknown?: boolean }
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isSafeText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
}

function opPrefix(op: string): string {
  return op.slice(0, op.indexOf('.'))
}

function isInternalOp(op: string): boolean {
  const prefix = opPrefix(op)
  return (INTERNAL_PREFIXES as readonly string[]).includes(prefix)
}

function isProxyOp(op: string): boolean {
  const prefix = opPrefix(op)
  return (PROXY_PREFIXES as readonly string[]).includes(prefix)
}

function toFleetError(error: unknown): FleetRouterError {
  if (error instanceof FleetRouterError) return error
  const candidate = error as { code?: unknown; message?: unknown } | undefined
  const rawCode = typeof candidate?.code === 'string' && SAFE_ERROR_CODE.test(candidate.code) ? candidate.code : 'handler_failed'
  const message = typeof candidate?.message === 'string' && candidate.message.length > 0
    ? candidate.message.slice(0, MAX_MESSAGE)
    : 'fleet request failed'
  return new FleetRouterError(rawCode as FleetRouterErrorCode, message)
}

function parseEnvelope(raw: unknown): FleetRpcEnvelope {
  if (!isRecord(raw)) throw new FleetRouterError('invalid_request', 'fleet envelope must be an object')
  const keys = Object.keys(raw).sort().join(',')
  if (keys !== 'id,kind,op,payload,version' && keys !== 'id,kind,op,payload,proxy,version') {
    throw new FleetRouterError('invalid_request', 'fleet envelope has unexpected fields')
  }
  if (raw.kind !== ENVELOPE_KIND || raw.version !== ENVELOPE_VERSION) {
    throw new FleetRouterError('invalid_request', 'fleet envelope version is unsupported')
  }
  if (!isSafeText(raw.id, MAX_ID) || !isSafeText(raw.op, MAX_OP) || !SAFE_OP.test(raw.op)) {
    throw new FleetRouterError('invalid_request', 'fleet envelope id or op is invalid')
  }
  if (!('payload' in raw)) throw new FleetRouterError('invalid_request', 'fleet envelope payload is missing')
  return raw as unknown as FleetRpcEnvelope
}

function parseReply(raw: unknown, expectedId: string): FleetRpcReply {
  if (!isRecord(raw) || raw.kind !== REPLY_KIND || raw.version !== ENVELOPE_VERSION || raw.id !== expectedId) {
    throw new FleetRouterError('invalid_reply', 'fleet reply envelope is invalid')
  }
  if (raw.ok === true) {
    if (Object.keys(raw).sort().join(',') !== 'id,kind,ok,result,version') {
      throw new FleetRouterError('invalid_reply', 'fleet reply envelope has unexpected fields')
    }
    return raw as unknown as FleetRpcReply
  }
  if (raw.ok === false && isRecord(raw.error) && typeof raw.error.code === 'string' && typeof raw.error.message === 'string') {
    return raw as unknown as FleetRpcReply
  }
  throw new FleetRouterError('invalid_reply', 'fleet reply envelope is malformed')
}

function wireError(error: FleetRouterError): { code: string; message: string; unknown?: boolean } {
  const code = SAFE_ERROR_CODE.test(error.code) ? error.code : 'handler_failed'
  return {
    code,
    message: error.message.slice(0, MAX_MESSAGE),
    ...(error.outcomeUnknown ? { unknown: true } : {})
  }
}

interface RequestMutation {
  mutating: boolean
  idempotencyKey?: string
}

function mutationOfRequest(request: FleetRequest): RequestMutation {
  switch (request.op) {
    case 'schedule.create':
    case 'schedule.update':
    case 'schedule.delete':
    case 'schedule.run':
    case 'schedule.stop':
    case 'session.create':
    case 'session.send':
      return { mutating: true, idempotencyKey: request.clientRequestId }
    case 'session.interrupt':
    case 'notification.read':
      return { mutating: true }
    default:
      return { mutating: false }
  }
}

function callerScopeKey(authority: FleetCallerAuthority): string {
  if (authority.surface === 'mcp') return `mcp:${authority.agent?.sessionKey ?? ''}:${authority.agent?.runId ?? ''}`
  if (authority.surface === 'iphone') return `iphone:${authority.deviceId ?? ''}`
  return 'desktop'
}

function pairedMachineIds(deps: FleetRouterDeps): Set<string> {
  const ids = new Set<string>([deps.transport.localId])
  for (const peer of deps.transport.peers()) ids.add(peer.id)
  return ids
}

function trustedPeer(deps: FleetRouterDeps, peerId: string): FleetPeerIdentity | null {
  if (deps.trustPeer) return deps.trustPeer(peerId)
  const peer = deps.transport.peers().find((candidate) => candidate.id === peerId)
  return peer && peer.online ? { id: peer.id, label: peer.label } : null
}

function remotePeer(deps: FleetRouterDeps, peerId: string): FleetTransportPeer {
  if (peerId === deps.transport.localId) throw new FleetRouterError('invalid_request', 'local machine is not a remote peer')
  const peer = deps.transport.peers().find((candidate) => candidate.id === peerId)
  if (!peer) throw new FleetRouterError('machine_unavailable', 'machine is not a paired fleet peer')
  if (!peer.online) throw new FleetRouterError('machine_unavailable', 'fleet peer is offline')
  return peer
}

function proxyClaimFor(authority: FleetCallerAuthority): FleetForwardedCaller {
  if (authority.agent) {
    const maxHop = authority.maxHop ?? SESSION_MESSAGING_LIMITS.maxHop
    if (authority.agent.hop + 1 > maxHop) {
      throw new FleetRouterError('hop_limit_exceeded', 'forwarding this caller would exceed the hop limit')
    }
  }
  return forwardedCallerFromAuthority(authority)
}

async function resolveLookups(
  deps: FleetRouterDeps,
  request: FleetRequest,
  preset?: { schedule?: FleetScheduleTarget | null }
): Promise<{ session: FleetSessionTarget | null | undefined; schedule: FleetScheduleTarget | null | undefined }> {
  const sessionKey = fleetRequestSessionKey(request)
  const scheduleId = fleetRequestScheduleId(request)
  const session = sessionKey === undefined
    ? null
    : deps.lookupSession
      ? await deps.lookupSession(sessionKey)
      : undefined
  const schedule = scheduleId === undefined
    ? null
    : preset?.schedule !== undefined
      ? preset.schedule
      : deps.lookupSchedule
        ? await deps.lookupSchedule(scheduleId)
        : undefined
  return { session, schedule }
}

function sessionPeer(deps: FleetRouterDeps, request: FleetRequest): Promise<string | null> {
  const localId = deps.transport.localId
  const remoteOrLocal = (machineId: string): string | null => (machineId === localId ? null : machineId)
  if (request.op === 'session.create') return Promise.resolve(remoteOrLocal(request.machineId))
  if (request.op === 'session.list') {
    return Promise.resolve(request.machineId === undefined ? null : remoteOrLocal(request.machineId))
  }
  if (request.op !== 'session.read' && request.op !== 'session.send' && request.op !== 'session.wait' && request.op !== 'session.interrupt') {
    return Promise.resolve(null)
  }
  if (request.machineId !== undefined) return Promise.resolve(remoteOrLocal(request.machineId))
  return (async () => {
    if (!deps.resolveSessionMachine) return null
    const machineId = await deps.resolveSessionMachine(request.sessionKey)
    return machineId === null || machineId === localId ? null : machineId
  })()
}

async function verifyScheduleExecution(
  deps: FleetRouterDeps,
  peer: FleetPeerIdentity,
  request: Extract<FleetRequest, { op: 'schedule.run' | 'schedule.stop' | 'schedule.get' | 'schedule.history' }>
): Promise<FleetSyncedPlan> {
  const scheduleId = request.scheduleId
  const plan = await deps.plans.localPlan(scheduleId)
  if (!plan || plan.complete !== true || plan.schedule.id !== scheduleId) {
    throw new FleetRouterError('plan_missing', 'cross-machine schedule request requires a complete locally synced plan')
  }
  if (request.op === 'schedule.run' && plan.schedule.state !== 'active') {
    throw new FleetRouterError('schedule_inactive', 'only an active synced schedule may be run remotely')
  }
  const runId = request.op === 'schedule.stop' ? request.runId : undefined
  const right = await deps.quorum.executionRight({
    scheduleId,
    ...(runId !== undefined ? { runId } : {}),
    machineId: deps.transport.localId
  })
  if (!right || right.scheduleId !== scheduleId || right.machineId !== deps.transport.localId) {
    throw new FleetRouterError('execution_right_missing', 'cross-machine schedule request requires a local execution right')
  }
  if (runId !== undefined && right.runId !== null && right.runId !== runId) {
    throw new FleetRouterError('execution_right_missing', 'execution right is not bound to this run')
  }
  if (right.peerId !== undefined && right.peerId !== peer.id) {
    throw new FleetRouterError('execution_right_missing', 'execution right was granted to another peer')
  }
  const now = (deps.now ?? Date.now)()
  if (right.expiresAt !== null && right.expiresAt <= now) {
    throw new FleetRouterError('execution_right_expired', 'local execution right has expired')
  }
  return plan
}

const SCHEDULE_PEER_GUARDED = new Set(['schedule.run', 'schedule.stop', 'schedule.get', 'schedule.history'])
const SCHEDULE_PEER_FORBIDDEN = new Set(['schedule.create', 'schedule.update', 'schedule.delete'])

export function createFleetRouter(deps: FleetRouterDeps): FleetRouter {
  const localId = deps.transport.localId
  const inflight = new Map<string, Promise<unknown>>()

  async function sendEnvelope(
    peerId: string,
    envelope: FleetRpcEnvelope,
    options: { unknownOnFailure: boolean; inflightKey?: string }
  ): Promise<unknown> {
    remotePeer(deps, peerId)
    const run = async (): Promise<unknown> => {
      let raw: unknown
      try {
        raw = await deps.transport.call(peerId, envelope)
      } catch (error) {
        if (options.unknownOnFailure) {
          throw new FleetRouterError('outcome_unknown', 'fleet peer call failed after dispatch; outcome is unknown', {
            outcomeUnknown: true
          })
        }
        const code = (error as { code?: unknown } | undefined)?.code
        throw new FleetRouterError('transport_failed', typeof code === 'string' ? `fleet transport failed: ${code}` : 'fleet transport failed')
      }
      let reply: FleetRpcReply
      try {
        reply = parseReply(raw, envelope.id)
      } catch (error) {
        if (options.unknownOnFailure) {
          throw new FleetRouterError('outcome_unknown', 'fleet peer reply was unreadable; outcome is unknown', {
            outcomeUnknown: true
          })
        }
        throw error
      }
      if (!reply.ok) {
        throw new FleetRouterError(reply.error.code as FleetRouterErrorCode, reply.error.message, {
          outcomeUnknown: reply.error.unknown === true
        })
      }
      return reply.result
    }
    const key = options.inflightKey
    if (key === undefined) return run()
    const existing = inflight.get(key)
    if (existing) return existing
    const promise = run()
    inflight.set(key, promise)
    const cleanup = (): void => {
      if (inflight.get(key) === promise) inflight.delete(key)
    }
    void promise.then(cleanup, cleanup)
    return promise
  }

  function localContext(authority: FleetCallerAuthority): FleetCallContext {
    return { source: 'local', authority, origin: authority.origin, localId }
  }

  async function dispatchSession(
    authority: FleetCallerAuthority,
    request: FleetRequest
  ): Promise<unknown> {
    const peerId = await sessionPeer(deps, request)
    if (peerId === null) {
      return await deps.executor.handle(request, localContext(authority))
    }
    const mutation = mutationOfRequest(request)
    const envelope: FleetRpcEnvelope = {
      kind: ENVELOPE_KIND,
      version: ENVELOPE_VERSION,
      id: randomUUID(),
      op: request.op,
      payload: request,
      proxy: proxyClaimFor(authority)
    }
    const inflightKey = mutation.idempotencyKey === undefined
      ? undefined
      : `${peerId}|${request.op}|${callerScopeKey(authority)}|${mutation.idempotencyKey}`
    return await sendEnvelope(peerId, envelope, {
      unknownOnFailure: mutation.mutating,
      ...(inflightKey !== undefined ? { inflightKey } : {})
    })
  }

  async function checkNotificationRead(authority: FleetCallerAuthority, request: FleetRequest): Promise<void> {
    if (authority.surface !== 'mcp' || request.op !== 'notification.read') return
    const workspace = authority.workspace
    if (!workspace) throw new FleetRouterError('invalid_authority', 'MCP authority requires a workspace')
    if (!deps.lookupNotification) {
      throw new FleetRouterError('target_not_allowed', 'notification workspace cannot be verified')
    }
    for (const id of request.ids) {
      const target = await deps.lookupNotification(id)
      if (target === null) continue
      const visible = await fleetNotificationTargetVisible(target, workspace, {
        lookupSession: deps.lookupSession,
        lookupSchedule: deps.lookupSchedule
      })
      if (!visible) throw new FleetRouterError('workspace_not_allowed', 'notification is outside the caller workspace')
    }
  }

  async function dispatchLocal(authority: FleetCallerAuthority, request: FleetRequest): Promise<unknown> {
    const lookups = await resolveLookups(deps, request)
    const authorization = authorizeFleetRequest(authority, request, {
      pairedMachines: pairedMachineIds(deps),
      session: lookups.session,
      schedule: lookups.schedule
    })
    if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
    const effective = authorization.request
    await checkNotificationRead(authority, effective)
    const prefix = opPrefix(effective.op)
    let result: unknown
    if (prefix === 'machine') result = await deps.machines.handle(effective, localContext(authority))
    else if (prefix === 'session') result = await dispatchSession(authority, effective)
    else result = await deps.scheduler.handle(effective, localContext(authority))
    return await filterFleetResultForAuthority(authority, effective, result, {
      lookupSession: deps.lookupSession,
      lookupSchedule: deps.lookupSchedule,
      pairedMachines: pairedMachineIds(deps)
    })
  }

  function portFor(source: FleetCallerSource): FleetPort {
    return {
      request: async <R extends FleetRequest>(raw: R): Promise<FleetResult<R>> => {
        const authority = await source.resolve()
        if (!authority || !validFleetAuthority(authority)) {
          throw new FleetRouterError('unauthorized', 'fleet caller is not authorized')
        }
        let request: FleetRequest
        try {
          request = parseFleetRequest(raw)
        } catch (error) {
          throw new FleetRouterError('invalid_request', (error as Error).message)
        }
        try {
          return (await dispatchLocal(authority, request)) as FleetResult<R>
        } catch (error) {
          throw toFleetError(error)
        }
      }
    }
  }

  async function callPeer(peerId: string, request: FleetPeerCallRequest): Promise<unknown> {
    if (!isSafeText(request.op, MAX_OP) || !SAFE_OP.test(request.op)) {
      throw new FleetRouterError('invalid_request', 'fleet peer op is invalid')
    }
    let proxy: FleetForwardedCaller | undefined
    if (isInternalOp(request.op)) {
      if (request.authority !== undefined) {
        throw new FleetRouterError('invalid_request', 'internal fleet RPC does not carry caller authority')
      }
    } else if (isProxyOp(request.op)) {
      if (!request.authority || !validFleetAuthority(request.authority)) {
        throw new FleetRouterError('invalid_authority', 'proxied fleet RPC requires a valid caller authority')
      }
      let parsed: FleetRequest
      try {
        parsed = parseFleetRequest(request.payload)
      } catch (error) {
        throw new FleetRouterError('invalid_request', (error as Error).message)
      }
      if (parsed.op !== request.op) throw new FleetRouterError('invalid_request', 'op does not match the proxied request')
      proxy = proxyClaimFor(request.authority)
    } else {
      throw new FleetRouterError('unknown_op', `unknown fleet op: ${request.op}`)
    }
    const envelope: FleetRpcEnvelope = {
      kind: ENVELOPE_KIND,
      version: ENVELOPE_VERSION,
      id: randomUUID(),
      op: request.op,
      payload: request.payload ?? null,
      ...(proxy !== undefined ? { proxy } : {})
    }
    const callerScope = request.authority === undefined ? '' : callerScopeKey(request.authority)
    const inflightKey = request.idempotencyKey === undefined
      ? undefined
      : `${peerId}|${request.op}|${callerScope}|${request.idempotencyKey}`
    return await sendEnvelope(peerId, envelope, {
      unknownOnFailure: request.unknownOnFailure === true,
      ...(inflightKey === undefined ? {} : { inflightKey })
    })
  }

  async function dispatchInbound(peer: FleetPeerIdentity, envelope: FleetRpcEnvelope): Promise<unknown> {
    const op = envelope.op
    const prefix = opPrefix(op)
    if (isInternalOp(op)) {
      if (envelope.proxy !== undefined) {
        throw new FleetRouterError('invalid_request', 'internal fleet RPC must not carry proxied caller authority')
      }
      if (prefix === 'machine') return await deps.machines.handlePeer(peer, envelope.payload)
      if (prefix === 'sync') return await deps.sync.handlePeer(peer, envelope.payload)
      if (prefix === 'runtime') {
        if (!RUNTIME_OPS.has(op)) throw new FleetRouterError('unknown_op', `unknown fleet runtime op: ${op}`)
        if (!deps.runtime) throw new FleetRouterError('unknown_op', 'fleet runtime RPC is not configured')
        return await deps.runtime.handlePeer(peer, op, envelope.payload)
      }
      return await deps.quorum.handlePeer(peer, envelope.payload)
    }
    if (!isProxyOp(op)) throw new FleetRouterError('unknown_op', `unknown fleet op: ${op}`)
    if (envelope.proxy === undefined) {
      throw new FleetRouterError('invalid_authority', 'proxied fleet RPC requires a caller ceiling')
    }
    if (envelope.proxy.hops !== 1) {
      throw new FleetRouterError('loop_detected', 'chained fleet proxy is not allowed')
    }
    const forwarded = createForwardedAuthority(envelope.proxy, { machineId: localId })
    if (!forwarded.ok) throw new FleetRouterError(forwarded.code, forwarded.message)
    let authority = forwarded.authority
    if (authority.workspace && deps.mapForwardedWorkspace) {
      const mapped = await deps.mapForwardedWorkspace(authority.workspace)
      if (!mapped) throw new FleetRouterError('workspace_not_allowed', 'forwarded caller workspace is not available locally')
      authority = { ...authority, workspace: mapped }
    }
    let request: FleetRequest
    try {
      request = parseFleetRequest(envelope.payload)
    } catch (error) {
      throw new FleetRouterError('invalid_request', (error as Error).message)
    }
    if (request.op !== op) throw new FleetRouterError('invalid_request', 'envelope op does not match the request op')
    if (prefix === 'session' && 'machineId' in request && request.machineId !== undefined && request.machineId !== localId) {
      throw new FleetRouterError('not_local', 'inbound session request targets another machine; chained proxy is not allowed')
    }
    const proxy: FleetProxyIdentity = {
      peerId: peer.id,
      surface: authority.surface,
      origin: authority.origin,
      hop: authority.agent?.hop ?? 1,
      ...(authority.workspace ? { workspace: authority.workspace } : {}),
      ...(authority.agent ? { grantId: authority.agent.grantId } : {})
    }
    const context: FleetCallContext = {
      source: 'peer',
      authority,
      origin: authority.origin,
      localId,
      peerId: peer.id,
      proxy
    }
    if (prefix === 'schedule') {
      if (SCHEDULE_PEER_FORBIDDEN.has(request.op)) {
        throw new FleetRouterError('forbidden', 'remote peers cannot create or modify schedules; plans sync through sync.*')
      }
    }
    if (prefix === 'schedule' && SCHEDULE_PEER_GUARDED.has(request.op)) {
      if (!authority.caps.has(fleetCapabilityForRequest(request))) {
        throw new FleetRouterError('capability_denied', 'forwarded caller lacks the capability for this schedule op')
      }
      const guarded = request as Extract<FleetRequest, { op: 'schedule.run' | 'schedule.stop' | 'schedule.get' | 'schedule.history' }>
      const plan = await verifyScheduleExecution(deps, peer, guarded)
      const lookups = await resolveLookups(deps, request, {
        schedule: { workspaceRefs: workspaceRefsForSchedule(plan.schedule.workspace) }
      })
      const authorization = authorizeFleetRequest(authority, request, {
        pairedMachines: pairedMachineIds(deps),
        session: lookups.session,
        schedule: lookups.schedule
      })
      if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
      const result = await deps.scheduler.handle(authorization.request, context)
      return await filterFleetResultForAuthority(authority, authorization.request, result, {
        lookupSession: deps.lookupSession,
        lookupSchedule: deps.lookupSchedule,
        pairedMachines: pairedMachineIds(deps)
      })
    }
    const lookups = await resolveLookups(deps, request)
    const authorization = authorizeFleetRequest(authority, request, {
      pairedMachines: pairedMachineIds(deps),
      session: lookups.session,
      schedule: lookups.schedule
    })
    if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
    await checkNotificationRead(authority, authorization.request)
    let result: unknown
    if (prefix === 'session') result = await deps.executor.handle(authorization.request, context)
    else result = await deps.scheduler.handle(authorization.request, context)
    return await filterFleetResultForAuthority(authority, authorization.request, result, {
      lookupSession: deps.lookupSession,
      lookupSchedule: deps.lookupSchedule,
      pairedMachines: pairedMachineIds(deps)
    })
  }

  async function handleInbound(peerId: string, raw: unknown): Promise<unknown> {
    let envelopeId = ''
    if (isRecord(raw) && typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID) envelopeId = raw.id
    try {
      const peer = trustedPeer(deps, peerId)
      if (!peer) throw new FleetRouterError('peer_unauthorized', 'fleet peer is not paired')
      const envelope = parseEnvelope(raw)
      envelopeId = envelope.id
      const result = await dispatchInbound(peer, envelope)
      return { kind: REPLY_KIND, version: ENVELOPE_VERSION, id: envelope.id, ok: true, result } satisfies FleetRpcReply
    } catch (error) {
      return {
        kind: REPLY_KIND,
        version: ENVELOPE_VERSION,
        id: envelopeId,
        ok: false,
        error: wireError(toFleetError(error))
      } satisfies FleetRpcReply
    }
  }

  deps.transport.handle((peerId, request) => handleInbound(peerId, request))

  return {
    localId,
    portFor,
    callPeer,
    peers: () => deps.transport.peers(),
    close: () => deps.transport.close()
  }
}
