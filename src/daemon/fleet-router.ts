import { createHash, randomUUID } from 'node:crypto'
import {
  parseFleetRequest,
  FLEET_SCHEMA_VERSION,
  FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT,
  FLEET_NOTIFICATION_LIST_MAX_LIMIT,
  FLEET_SCHEDULE_LIST_DEFAULT_LIMIT,
  FLEET_SCHEDULE_LIST_MAX_LIMIT,
  FLEET_SESSION_LIST_DEFAULT_LIMIT,
  FLEET_SESSION_LIST_MAX_LIMIT,
  type FleetOrigin,
  type FleetPort,
  type FleetRequest,
  type FleetResult,
  type FleetSurface,
  type Schedule
} from '../shared/fleet'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import { requestHash } from './fleet-store-receipts'
import {
  authorizeFleetRequest,
  createForwardedAuthority,
  filterFleetResultForAuthority,
  fleetNotificationTargetVisible,
  fleetNotificationVisible,
  fleetRemoteSessionRowVisible,
  fleetScheduleRowVisible,
  fleetSessionPermissionDenial,
  fleetSessionRowVisible,
  validateFleetRemoteSessionListPage,
  forwardedCallerFromAuthority,
  validFleetAuthority,
  fleetCapabilityForRequest,
  fleetRequestScheduleId,
  fleetRequestSessionKey,
  workspaceRefsForSchedule,
  type FleetCallerAuthority,
  type FleetCallerWorkspace,
  type FleetForwardedCaller,
  type FleetResultFilterContext,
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
  initialConnectionPending?(peerId: string): boolean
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
  runId: string | null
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

function proxyClaimFor(authority: FleetCallerAuthority, op: FleetRequest['op']): FleetForwardedCaller {
  if (authority.agent) {
    const maxHop = authority.maxHop ?? SESSION_MESSAGING_LIMITS.maxHop
    if (authority.agent.hop + 1 > maxHop) {
      throw new FleetRouterError('hop_limit_exceeded', 'forwarding this caller would exceed the hop limit')
    }
  }
  const claim = forwardedCallerFromAuthority(authority)
  claim.origin = { ...authority.origin }
  if (authority.surface === 'mcp' && (op === 'session.create' || op === 'session.send')) {
    claim.callerProvider = authority.callerProvider
  }
  return claim
}

async function resolveLookups(
  deps: FleetRouterDeps,
  request: FleetRequest,
  preset?: { schedule?: FleetScheduleTarget | null },
  lookups: Pick<FleetResultFilterContext, 'lookupSession' | 'lookupSchedule'> = deps
): Promise<{ session: FleetSessionTarget | null | undefined; schedule: FleetScheduleTarget | null | undefined }> {
  const sessionKey = fleetRequestSessionKey(request)
  const scheduleId = fleetRequestScheduleId(request)
  const session = sessionKey === undefined
    ? null
    : lookups.lookupSession
      ? await lookups.lookupSession(sessionKey)
      : undefined
  const schedule = scheduleId === undefined
    ? null
    : preset?.schedule !== undefined
      ? preset.schedule
      : lookups.lookupSchedule
        ? await lookups.lookupSchedule(scheduleId)
        : undefined
  return { session, schedule }
}

const SCOPED_LIST_CURSOR_VERSION = 2
const SCOPED_LIST_MAX_CURSOR_LENGTH = 512
const SCOPED_LIST_MAX_HOST_PAGES = 1000

interface HostListPage {
  items: unknown[]
  nextCursor: string | null
}

type TimedCursor = { kind: 'notification' | 'schedule'; t: number; id: string }
type ScopedListCursor = TimedCursor | { kind: 'session'; anchor: string }

interface TimedListEntry {
  item: unknown
  t: number
  id: string
}

interface SessionListEntry {
  item: unknown
  sessionKey: string
  anchor: string
}

function invalidScopedCursor(): FleetRouterError {
  return new FleetRouterError('invalid_request', 'invalid_cursor')
}

function validKeyId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0')
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function encodeScopedListCursor(cursor: ScopedListCursor): string {
  const encoded = Buffer.from(JSON.stringify({ v: SCOPED_LIST_CURSOR_VERSION, ...cursor }), 'utf8').toString('base64url')
  if (encoded.length === 0 || encoded.length > SCOPED_LIST_MAX_CURSOR_LENGTH) {
    throw new FleetRouterError('handler_failed', 'fleet list cursor is too long')
  }
  return encoded
}

function decodeScopedListCursor(cursor: string | undefined): ScopedListCursor | null | undefined {
  if (cursor === undefined) return undefined
  if (cursor.length === 0 || cursor.length > SCOPED_LIST_MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.v !== SCOPED_LIST_CURSOR_VERSION) return null
  if (raw.kind === 'notification' || raw.kind === 'schedule') {
    if (Object.keys(raw).length !== 4 || !validTimestamp(raw.t) || !validKeyId(raw.id)) return null
    return { kind: raw.kind, t: raw.t, id: raw.id }
  }
  if (raw.kind === 'session') {
    if (Object.keys(raw).length !== 3 || typeof raw.anchor !== 'string' || !/^[0-9a-f]{64}$/.test(raw.anchor)) return null
    return { kind: 'session', anchor: raw.anchor }
  }
  return null
}

function decodeTimedCursor(
  rawCursor: string | undefined,
  kind: TimedCursor['kind']
): TimedCursor | undefined {
  const decoded = decodeScopedListCursor(rawCursor)
  if (decoded === null) throw invalidScopedCursor()
  if (decoded === undefined) return undefined
  if (decoded.kind !== kind) throw invalidScopedCursor()
  return decoded
}

function decodeSessionCursor(rawCursor: string | undefined): string | undefined {
  const decoded = decodeScopedListCursor(rawCursor)
  if (decoded === null) throw invalidScopedCursor()
  if (decoded === undefined) return undefined
  if (decoded.kind !== 'session') throw invalidScopedCursor()
  return decoded.anchor
}

function timedListEntry(item: unknown, field: 'createdAt' | 'updatedAt'): TimedListEntry {
  if (!isRecord(item) || !validKeyId(item.id) || !validTimestamp(item[field])) {
    throw new FleetRouterError('handler_failed', `fleet list row ${field} key is malformed`)
  }
  return { item, t: item[field], id: item.id }
}

function compareTimedEntries(left: TimedListEntry, right: TimedListEntry): number {
  if (left.t !== right.t) return right.t - left.t
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

function afterTimedCursor(entry: TimedListEntry, cursor: TimedCursor): boolean {
  return entry.t < cursor.t || (entry.t === cursor.t && entry.id > cursor.id)
}

// Session keys can be up to 512 characters; the cursor stores a fixed-size digest that still pins the exact key in the authorized list.
function sessionAnchorFor(sessionKey: string): string {
  return createHash('sha256').update(sessionKey).digest('hex')
}

function sessionListEntry(item: unknown): SessionListEntry {
  if (!isRecord(item) || typeof item.sessionKey !== 'string' || item.sessionKey.length === 0 || item.sessionKey.length > 512 || item.sessionKey.includes('\0')) {
    throw new FleetRouterError('handler_failed', 'fleet list row sessionKey is malformed')
  }
  return { item, sessionKey: item.sessionKey, anchor: sessionAnchorFor(item.sessionKey) }
}

function compareSessionEntries(left: SessionListEntry, right: SessionListEntry): number {
  if (left.sessionKey === right.sessionKey) return 0
  return left.sessionKey < right.sessionKey ? -1 : 1
}

function hostListPage(raw: unknown, key: 'notifications' | 'schedules' | 'sessions'): HostListPage | null {
  if (!isRecord(raw) || !Array.isArray(raw[key])) return null
  const nextCursor = raw.nextCursor
  if (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== 'string') return null
  return { items: raw[key] as unknown[], nextCursor: typeof nextCursor === 'string' ? nextCursor : null }
}

/**
 * Workspace-scoped list pagination: walk host pages, keep rows the caller workspace may see,
 * then sort and page only those rows by a stable key. Caller cursors are scoped keys, never
 * host cursors or offsets, and raw-cursor cycles fail closed.
 */
async function collectAuthorizedList(
  fetchPage: (cursor: string | undefined) => Promise<unknown>,
  key: 'notifications' | 'schedules' | 'sessions',
  visible: (item: unknown) => boolean | Promise<boolean>
): Promise<unknown[]> {
  const firstRaw = await fetchPage(undefined)
  const firstPage = hostListPage(firstRaw, key)
  // A malformed host page cannot be scoped safely; never return its raw payload.
  if (firstPage === null) throw new FleetRouterError('handler_failed', `fleet list returned no ${key}`)
  const items: unknown[] = []
  const seen = new Set<string>()
  let page = firstPage
  let cursor: string | undefined
  for (let pages = 0; ; pages += 1) {
    if (pages >= SCOPED_LIST_MAX_HOST_PAGES) {
      throw new FleetRouterError('handler_failed', 'fleet list scan exceeded page limit')
    }
    for (const item of page.items) {
      if (await visible(item)) items.push(item)
    }
    if (page.nextCursor === null) return items
    if (page.nextCursor === cursor || seen.has(page.nextCursor)) {
      throw new FleetRouterError('handler_failed', 'fleet list cursor did not advance')
    }
    seen.add(page.nextCursor)
    cursor = page.nextCursor
    const raw = await fetchPage(cursor)
    const next = hostListPage(raw, key)
    if (next === null) throw new FleetRouterError('handler_failed', `fleet list returned no ${key}`)
    page = next
  }
}

async function scopedScheduleList(
  workspace: FleetCallerWorkspace,
  request: Extract<FleetRequest, { op: 'schedule.list' }>,
  handle: (request: FleetRequest) => Promise<unknown>
): Promise<unknown> {
  const cursor = decodeTimedCursor(request.cursor, 'schedule')
  const items = await collectAuthorizedList(
    async (hostCursor) => await handle({
      op: 'schedule.list',
      ...(request.state !== undefined ? { state: request.state } : {}),
      ...(hostCursor !== undefined ? { cursor: hostCursor } : {}),
      limit: FLEET_SCHEDULE_LIST_MAX_LIMIT
    }),
    'schedules',
    (schedule) => fleetScheduleRowVisible(schedule, workspace)
  )
  const entries = items.map((item) => timedListEntry(item, 'updatedAt')).sort(compareTimedEntries)
  const matching = cursor === undefined ? entries : entries.filter((entry) => afterTimedCursor(entry, cursor))
  const limit = request.limit ?? FLEET_SCHEDULE_LIST_DEFAULT_LIMIT
  const pageEntries = matching.slice(0, limit)
  const last = pageEntries[pageEntries.length - 1]
  const nextCursor = matching.length > limit && last
    ? encodeScopedListCursor({ kind: 'schedule', t: last.t, id: last.id })
    : null
  return { schedules: pageEntries.map((entry) => entry.item), nextCursor, total: entries.length }
}

async function scopedNotificationList(
  workspace: FleetCallerWorkspace,
  request: Extract<FleetRequest, { op: 'notification.list' }>,
  handle: (request: FleetRequest) => Promise<unknown>,
  context: FleetResultFilterContext
): Promise<unknown> {
  const cursor = decodeTimedCursor(request.cursor, 'notification')
  const items = await collectAuthorizedList(
    async (hostCursor) => await handle({
      op: 'notification.list',
      ...(hostCursor !== undefined ? { cursor: hostCursor } : {}),
      limit: FLEET_NOTIFICATION_LIST_MAX_LIMIT
    }),
    'notifications',
    (notification) => fleetNotificationVisible(notification, workspace, context)
  )
  const entries = items.map((item) => timedListEntry(item, 'createdAt')).sort(compareTimedEntries)
  const unread = entries.filter((entry) => isRecord(entry.item) && entry.item.readAt === null).length
  const matching = entries.filter((entry) => {
    const item = entry.item
    if (!isRecord(item)) return false
    if (request.unreadOnly === true && item.readAt !== null) return false
    if (request.since !== undefined && entry.t < request.since) return false
    if (request.before !== undefined && entry.t > request.before) return false
    return true
  })
  const afterCursor = cursor === undefined ? matching : matching.filter((entry) => afterTimedCursor(entry, cursor))
  const limit = request.limit ?? FLEET_NOTIFICATION_LIST_DEFAULT_LIMIT
  const pageEntries = afterCursor.slice(0, limit)
  const last = pageEntries[pageEntries.length - 1]
  const nextCursor = afterCursor.length > limit && last
    ? encodeScopedListCursor({ kind: 'notification', t: last.t, id: last.id })
    : null
  return { notifications: pageEntries.map((entry) => entry.item), nextCursor, total: matching.length, unread }
}

function sessionListPage(
  items: unknown[],
  request: Extract<FleetRequest, { op: 'session.list' }>,
  anchor: string | undefined
): unknown {
  const entries = items.map(sessionListEntry).sort(compareSessionEntries)
  let start = 0
  if (anchor !== undefined) {
    const index = entries.findIndex((entry) => entry.anchor === anchor)
    // The session key anchor is gone (archived/removed); do not guess an offset.
    if (index === -1) throw invalidScopedCursor()
    start = index + 1
  }
  const limit = request.limit ?? FLEET_SESSION_LIST_DEFAULT_LIMIT
  const pageEntries = entries.slice(start, start + limit)
  const last = pageEntries[pageEntries.length - 1]
  const nextCursor = start + pageEntries.length < entries.length && last
    ? encodeScopedListCursor({ kind: 'session', anchor: last.anchor })
    : null
  return { sessions: pageEntries.map((entry) => entry.item), nextCursor, total: entries.length }
}

async function scopedSessionList(
  workspace: FleetCallerWorkspace,
  request: Extract<FleetRequest, { op: 'session.list' }>,
  handle: (request: FleetRequest) => Promise<unknown>
): Promise<unknown> {
  const anchor = decodeSessionCursor(request.cursor)
  const { cursor: _cursor, limit: _limit, ...base } = request
  const items = await collectAuthorizedList(
    async (hostCursor) => await handle({
      ...base,
      ...(hostCursor !== undefined ? { cursor: hostCursor } : {}),
      limit: FLEET_SESSION_LIST_MAX_LIMIT
    }),
    'sessions',
    (session) => fleetSessionRowVisible(session, workspace)
  )
  return sessionListPage(items, request, anchor)
}

/**
 * MCP callers listing a remote machine: the target already mapped the forwarded workspace,
 * authorized it against its own path and paginated its scoped rows. Validate every remote
 * page/row (target machine and mapped path) instead of re-filtering with the caller's root,
 * and keep the caller's stable session-key pagination while walking old or new peer cursors.
 */
async function scopedRemoteSessionList(
  request: Extract<FleetRequest, { op: 'session.list' }>,
  targetMachineId: string,
  handle: (request: FleetRequest) => Promise<unknown>
): Promise<unknown> {
  const anchor = decodeSessionCursor(request.cursor)
  const { cursor: _cursor, limit: _limit, ...base } = request
  const items = await collectAuthorizedList(
    async (hostCursor) => validateFleetRemoteSessionListPage(await handle({
      ...base,
      ...(hostCursor !== undefined ? { cursor: hostCursor } : {}),
      limit: FLEET_SESSION_LIST_MAX_LIMIT
    }), targetMachineId),
    'sessions',
    (session) => fleetRemoteSessionRowVisible(session, targetMachineId)
  )
  return sessionListPage(items, request, anchor)
}

function createRequestLookupCache(
  deps: FleetRouterDeps
): Pick<FleetResultFilterContext, 'lookupSession' | 'lookupSchedule'> {
  const sessionLookups = new Map<string, Promise<FleetSessionTarget | null>>()
  const scheduleLookups = new Map<string, Promise<FleetScheduleTarget | null>>()
  const lookupSession = deps.lookupSession
  const lookupSchedule = deps.lookupSchedule
  const cache: Pick<FleetResultFilterContext, 'lookupSession' | 'lookupSchedule'> = {}
  if (lookupSession) {
    cache.lookupSession = (sessionKey) => {
      let pending = sessionLookups.get(sessionKey)
      if (!pending) {
        pending = Promise.resolve().then(() => lookupSession(sessionKey))
        sessionLookups.set(sessionKey, pending)
      }
      return pending
    }
  }
  if (lookupSchedule) {
    cache.lookupSchedule = (scheduleId) => {
      let pending = scheduleLookups.get(scheduleId)
      if (!pending) {
        pending = Promise.resolve().then(() => lookupSchedule(scheduleId))
        scheduleLookups.set(scheduleId, pending)
      }
      return pending
    }
  }
  return cache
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
  const inflight = new Map<string, { fingerprint: string; result: Promise<unknown> }>()

  async function shareInflight(
    machineId: string,
    request: FleetPeerCallRequest,
    run: () => Promise<unknown>
  ): Promise<unknown> {
    const { authority, idempotencyKey } = request
    if (idempotencyKey === undefined) return run()
    const key = requestHash({
      machineId, op: request.op, idempotencyKey,
      surface: authority?.surface,
      deviceId: authority?.deviceId,
      sessionKey: authority?.agent?.sessionKey,
      runId: authority?.agent?.runId,
      schedule: authority?.origin.kind === 'schedule' ? authority.origin : undefined
    })
    const fingerprint = requestHash({
      payload: request.payload ?? null,
      authority: authority && { ...authority, caps: [...authority.caps].sort() },
      unknownOnFailure: request.unknownOnFailure === true
    })
    const existing = inflight.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new FleetRouterError('idempotency_conflict', 'The in-flight request has different arguments or authorization')
      }
      return existing.result
    }
    // Install the reservation before a transport or local executor can re-enter the router.
    const result = Promise.resolve().then(run)
    inflight.set(key, { fingerprint, result })
    try {
      return await result
    } finally {
      inflight.delete(key)
    }
  }

  async function sendEnvelope(
    peerId: string,
    request: FleetPeerCallRequest,
    proxy?: FleetForwardedCaller
  ): Promise<unknown> {
    remotePeer(deps, peerId)
    return shareInflight(peerId, request, async () => {
      const envelope: FleetRpcEnvelope = {
        kind: ENVELOPE_KIND,
        version: ENVELOPE_VERSION,
        id: randomUUID(),
        op: request.op,
        payload: request.payload ?? null,
        ...(proxy !== undefined ? { proxy } : {})
      }
      let raw: unknown
      try {
        raw = await deps.transport.call(peerId, envelope)
      } catch (error) {
        if (request.unknownOnFailure) {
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
        if (request.unknownOnFailure) {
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
    })
  }

  function localContext(authority: FleetCallerAuthority): FleetCallContext {
    return { source: 'local', authority, origin: authority.origin, localId }
  }

  async function dispatchSession(
    authority: FleetCallerAuthority,
    request: FleetRequest
  ): Promise<unknown> {
    const peerId = await sessionPeer(deps, request)
    const mutation = mutationOfRequest(request)
    const call: FleetPeerCallRequest = {
      op: request.op,
      payload: request,
      authority,
      unknownOnFailure: mutation.mutating,
      idempotencyKey: mutation.idempotencyKey
    }
    if (peerId === null) {
      return shareInflight(localId, call, () => deps.executor.handle(request, localContext(authority)))
    }
    return sendEnvelope(peerId, call, proxyClaimFor(authority, request.op))
  }

  async function checkNotificationRead(
    authority: FleetCallerAuthority,
    request: FleetRequest,
    context: FleetResultFilterContext
  ): Promise<void> {
    if (authority.surface !== 'mcp' || request.op !== 'notification.read') return
    const workspace = authority.workspace
    if (!workspace) throw new FleetRouterError('invalid_authority', 'MCP authority requires a workspace')
    if (!deps.lookupNotification) {
      throw new FleetRouterError('target_not_allowed', 'notification workspace cannot be verified')
    }
    for (const id of request.ids) {
      const target = await deps.lookupNotification(id)
      if (target === null) continue
      const visible = await fleetNotificationTargetVisible(target, workspace, context)
      if (!visible) throw new FleetRouterError('workspace_not_allowed', 'notification is outside the caller workspace')
    }
  }

  async function dispatchLocal(authority: FleetCallerAuthority, request: FleetRequest): Promise<unknown> {
    const pairedMachines = pairedMachineIds(deps)
    const requestLookups = createRequestLookupCache(deps)
    const visibility: FleetResultFilterContext = { ...requestLookups, pairedMachines, localId }
    const lookups = await resolveLookups(deps, request, undefined, requestLookups)
    const authorization = authorizeFleetRequest(authority, request, {
      pairedMachines,
      session: lookups.session,
      schedule: lookups.schedule
    })
    if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
    const effective = authorization.request
    await checkNotificationRead(authority, effective, visibility)
    const prefix = opPrefix(effective.op)
    const workspace = authority.surface === 'mcp' ? authority.workspace : undefined
    let result: unknown
    if (prefix === 'machine') result = await deps.machines.handle(effective, localContext(authority))
    else if (prefix === 'session') {
      if (workspace && effective.op === 'session.list') {
        const remoteMachineId = effective.machineId !== undefined && effective.machineId !== localId
          ? effective.machineId
          : undefined
        result = remoteMachineId !== undefined
          ? await scopedRemoteSessionList(effective, remoteMachineId, (next) => dispatchSession(authority, next))
          : await scopedSessionList(workspace, effective, (next) => dispatchSession(authority, next))
      } else {
        result = await dispatchSession(authority, effective)
      }
    } else if (workspace && effective.op === 'schedule.list') {
      result = await scopedScheduleList(workspace, effective, (next) => deps.scheduler.handle(next, localContext(authority)))
    } else if (workspace && effective.op === 'notification.list') {
      result = await scopedNotificationList(workspace, effective, (next) => deps.scheduler.handle(next, localContext(authority)), visibility)
    } else {
      result = await deps.scheduler.handle(effective, localContext(authority))
    }
    return await filterFleetResultForAuthority(authority, effective, result, visibility)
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
          const caller = request.op === 'session.create' || request.op === 'session.send'
            ? structuredClone(authority)
            : authority
          return (await dispatchLocal(caller, request)) as FleetResult<R>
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
      if (request.idempotencyKey !== undefined) request = structuredClone(request)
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
      const denial = fleetSessionPermissionDenial(request.authority, parsed)
      if (denial) throw new FleetRouterError(denial.code, denial.message)
      proxy = proxyClaimFor(request.authority, parsed.op)
      request = {
        ...request,
        payload: parsed,
        idempotencyKey: mutationOfRequest(parsed).idempotencyKey ?? request.idempotencyKey
      }
    } else {
      throw new FleetRouterError('unknown_op', `unknown fleet op: ${request.op}`)
    }
    return sendEnvelope(peerId, request, proxy)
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
    const pairedMachines = pairedMachineIds(deps)
    const requestLookups = createRequestLookupCache(deps)
    const visibility: FleetResultFilterContext = { ...requestLookups, pairedMachines, localId }
    if (prefix === 'schedule' && SCHEDULE_PEER_GUARDED.has(request.op)) {
      if (!authority.caps.has(fleetCapabilityForRequest(request))) {
        throw new FleetRouterError('capability_denied', 'forwarded caller lacks the capability for this schedule op')
      }
      const guarded = request as Extract<FleetRequest, { op: 'schedule.run' | 'schedule.stop' | 'schedule.get' | 'schedule.history' }>
      const plan = await verifyScheduleExecution(deps, peer, guarded)
      const lookups = await resolveLookups(deps, request, {
        schedule: { workspaceRefs: workspaceRefsForSchedule(plan.schedule.workspace) }
      }, requestLookups)
      const authorization = authorizeFleetRequest(authority, request, {
        pairedMachines,
        session: lookups.session,
        schedule: lookups.schedule
      })
      if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
      const result = await deps.scheduler.handle(authorization.request, context)
      return await filterFleetResultForAuthority(authority, authorization.request, result, visibility)
    }
    const lookups = await resolveLookups(deps, request, undefined, requestLookups)
    const authorization = authorizeFleetRequest(authority, request, {
      pairedMachines,
      session: lookups.session,
      schedule: lookups.schedule
    })
    if (!authorization.ok) throw new FleetRouterError(authorization.code, authorization.message)
    const effective = authorization.request
    await checkNotificationRead(authority, effective, visibility)
    const workspace = authority.surface === 'mcp' ? authority.workspace : undefined
    let result: unknown
    if (prefix === 'session') {
      result = workspace && effective.op === 'session.list'
        ? await scopedSessionList(workspace, effective, (next) => deps.executor.handle(next, context))
        : await deps.executor.handle(effective, context)
    } else if (workspace && effective.op === 'schedule.list') {
      result = await scopedScheduleList(workspace, effective, (next) => deps.scheduler.handle(next, context))
    } else if (workspace && effective.op === 'notification.list') {
      result = await scopedNotificationList(workspace, effective, (next) => deps.scheduler.handle(next, context), visibility)
    } else {
      result = await deps.scheduler.handle(effective, context)
    }
    return await filterFleetResultForAuthority(authority, effective, result, visibility)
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
