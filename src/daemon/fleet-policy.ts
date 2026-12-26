import { isAbsolute, relative, resolve } from 'node:path'
import {
  type FleetModelChoice,
  type FleetModelPlan,
  type FleetOrigin,
  type FleetRequest,
  type FleetSessionWorkspace,
  type FleetSurface,
  type Schedule,
  type ScheduleWorkspace
} from '../shared/fleet'
import { permissionEffect, permissionEffectWithinCaller } from '../shared/permission-policy'
import { isProviderId, type ProviderId } from '../shared/provider'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { isAgentPermissionMode, type AgentPermissionMode } from '../shared/runtime-types'

// Trusted caller authority for the unified FleetPort. Identity arrives from an
// out-of-band authenticated channel (local desktop channel, paired device, or
// MCP endpoint credential); nothing in a FleetRequest can name or widen it.

export const FLEET_CAPABILITIES = [
  'machine.read',
  'session.read',
  'session.write',
  'schedule.read',
  'schedule.write',
  'schedule.run',
  'notification.read',
  'notification.write'
] as const

export type FleetCapability = (typeof FLEET_CAPABILITIES)[number]

const ALL_CAPABILITIES: ReadonlySet<FleetCapability> = new Set(FLEET_CAPABILITIES)

// A paired iPhone manages schedules, machines, session reads and notifications; starting or
// steering runs stays on the desktop surface (the bridge network route enforces the same set).
export const FLEET_SURFACE_CAPABILITIES: Record<FleetSurface, readonly FleetCapability[]> = {
  desktop: FLEET_CAPABILITIES,
  iphone: FLEET_CAPABILITIES.filter((cap) => cap !== 'session.write'),
  mcp: FLEET_CAPABILITIES
}

export type FleetModelDenialCode = 'cross_provider_permission_unsupported' | 'permission_wider_than_caller'

export type FleetDenialCode =
  | FleetModelDenialCode
  | 'invalid_authority'
  | 'capability_denied'
  | 'workspace_not_allowed'
  | 'machine_not_paired'
  | 'target_not_allowed'
  | 'hop_limit_exceeded'

export interface FleetDenial {
  ok: false
  code: FleetDenialCode
  message: string
}

export type FleetAuthorization =
  | { ok: true; request: FleetRequest; origin: FleetOrigin; capability: FleetCapability }
  | FleetDenial

export interface FleetCallerWorkspace {
  key: string
  cwd: string
  repository?: string
}

export interface FleetCallerAuthority {
  surface: FleetSurface
  origin: FleetOrigin
  caps: ReadonlySet<FleetCapability>
  machineId?: string
  deviceId?: string
  agent?: AgentCallerIdentity
  workspace?: FleetCallerWorkspace
  maxHop?: number
  callerProvider?: ProviderId
  permissionMode?: AgentPermissionMode
}

export type FleetWorkspaceRef =
  | { kind: 'path'; path: string }
  | { kind: 'repository'; repository: string }

export interface FleetSessionTarget {
  machineId: string | null
  cwd: string | null
  workspaceKey?: string
  /** Schedule the owning run belongs to; absent for ordinary sessions. */
  scheduleId?: string | null
  /** Run row id bound to this scheduled session; absent for ordinary sessions. */
  runId?: string | null
}

export interface FleetScheduleTarget {
  workspaceRefs: readonly FleetWorkspaceRef[]
}

export interface FleetAuthorizationContext {
  pairedMachines: ReadonlySet<string>
  /** Resolved when the request names a session; undefined when no lookup was available. */
  session?: FleetSessionTarget | null
  /** Resolved when the request names a schedule; undefined when no lookup was available. */
  schedule?: FleetScheduleTarget | null
}

export interface FleetForwardedCaller {
  surface: FleetSurface
  origin: FleetOrigin
  caps: readonly FleetCapability[]
  workspace?: FleetCallerWorkspace
  agent?: { sessionKey: string; runId: string; hop: number; grantId: string; providerSessionKey?: string }
  callerProvider?: ProviderId
  permissionMode?: AgentPermissionMode
  hops: number
}

const SURFACES: readonly FleetSurface[] = ['desktop', 'iphone', 'mcp']
const SAFE_TEXT = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')

function capabilitySet(surface: FleetSurface, caps: readonly FleetCapability[] | undefined): ReadonlySet<FleetCapability> | null {
  const allowed = new Set(FLEET_SURFACE_CAPABILITIES[surface])
  if (caps === undefined) return allowed
  const set = new Set<FleetCapability>()
  for (const cap of caps) {
    if (!ALL_CAPABILITIES.has(cap) || !allowed.has(cap)) return null
    set.add(cap)
  }
  return set
}

export function createDesktopAuthority(
  input: { machineId?: string; caps?: readonly FleetCapability[]; permissionMode?: AgentPermissionMode } = {}
): FleetCallerAuthority {
  const caps = capabilitySet('desktop', input.caps)
  if (!caps || (input.machineId !== undefined && !SAFE_TEXT(input.machineId, 128))) throw new Error('invalid_fleet_authority')
  if (input.permissionMode !== undefined && !isAgentPermissionMode(input.permissionMode)) throw new Error('invalid_fleet_authority')
  return {
    surface: 'desktop',
    origin: { kind: 'user', surface: 'desktop', ...(input.machineId ? { machineId: input.machineId } : {}) },
    caps,
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {})
  }
}

export function createScheduleAuthority(input: {
  scheduleId: string
  runId: string
  machineId?: string
  caps?: readonly FleetCapability[]
  permissionMode?: AgentPermissionMode
}): FleetCallerAuthority | null {
  if (!SAFE_TEXT(input.scheduleId, 128) || !SAFE_TEXT(input.runId, 128)) return null
  if (input.machineId !== undefined && !SAFE_TEXT(input.machineId, 128)) return null
  if (input.permissionMode !== undefined && !isAgentPermissionMode(input.permissionMode)) return null
  const caps = capabilitySet('desktop', input.caps)
  if (!caps) return null
  return {
    surface: 'desktop',
    origin: { kind: 'schedule', scheduleId: input.scheduleId, runId: input.runId },
    caps,
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {})
  }
}

export function createIphoneAuthority(input: {
  deviceId: string
  paired: boolean
  revoked?: boolean
  expiresAt?: number
  now?: number
  machineId?: string
  caps?: readonly FleetCapability[]
  permissionMode?: AgentPermissionMode
}): FleetCallerAuthority | null {
  if (!input.paired || input.revoked === true || !SAFE_TEXT(input.deviceId, 128)) return null
  if (input.expiresAt !== undefined && input.expiresAt <= (input.now ?? Date.now())) return null
  if (input.machineId !== undefined && !SAFE_TEXT(input.machineId, 128)) return null
  if (input.permissionMode !== undefined && !isAgentPermissionMode(input.permissionMode)) return null
  const caps = capabilitySet('iphone', input.caps)
  if (!caps) return null
  return {
    surface: 'iphone',
    origin: { kind: 'user', surface: 'iphone', ...(input.machineId ? { machineId: input.machineId } : {}) },
    caps,
    deviceId: input.deviceId,
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {})
  }
}

export function createMcpAuthority(input: {
  caller: AgentCallerIdentity
  callerProvider?: ProviderId
  workspace: FleetCallerWorkspace
  machineId?: string
  caps?: readonly FleetCapability[]
  permissionMode?: AgentPermissionMode
}): FleetCallerAuthority | null {
  const { caller, workspace } = input
  if (input.callerProvider !== undefined && !isProviderId(input.callerProvider)) return null
  if (input.permissionMode !== undefined && !isAgentPermissionMode(input.permissionMode)) return null
  if (!SAFE_TEXT(caller.sessionKey, 512) || !SAFE_TEXT(caller.runId, 512)) return null
  if (typeof caller.providerSessionKey !== 'string' || caller.providerSessionKey.length > 512) return null
  if (typeof caller.grantId !== 'string' || caller.grantId.length > 512) return null
  if (!Number.isSafeInteger(caller.hop) || caller.hop < 0 || caller.hop > SESSION_MESSAGING_LIMITS.maxHop) return null
  if (!SAFE_TEXT(workspace.key, 2048) || !SAFE_TEXT(workspace.cwd, 1024)) return null
  if (workspace.repository !== undefined && !SAFE_TEXT(workspace.repository, 1024)) return null
  if (input.machineId !== undefined && !SAFE_TEXT(input.machineId, 128)) return null
  const caps = capabilitySet('mcp', input.caps)
  if (!caps) return null
  return {
    surface: 'mcp',
    origin: { kind: 'agent', sessionKey: caller.sessionKey },
    caps,
    agent: { ...caller },
    ...(input.callerProvider !== undefined ? { callerProvider: input.callerProvider } : {}),
    workspace: { ...workspace },
    maxHop: SESSION_MESSAGING_LIMITS.maxHop,
    ...(input.machineId ? { machineId: input.machineId } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {})
  }
}

function validOrigin(value: unknown): value is FleetOrigin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const origin = value as Record<string, unknown>
  if (origin.kind === 'user') {
    if (origin.surface !== 'desktop' && origin.surface !== 'iphone') return false
    if (origin.machineId !== undefined && !SAFE_TEXT(origin.machineId, 128)) return false
    return Object.keys(origin).every((key) => ['kind', 'surface', 'machineId'].includes(key))
  }
  if (origin.kind === 'agent') {
    return SAFE_TEXT(origin.sessionKey, 512) && Object.keys(origin).every((key) => ['kind', 'sessionKey'].includes(key))
  }
  if (origin.kind === 'schedule') {
    return SAFE_TEXT(origin.scheduleId, 128) && SAFE_TEXT(origin.runId, 128) &&
      Object.keys(origin).every((key) => ['kind', 'scheduleId', 'runId'].includes(key))
  }
  return false
}

export function validFleetAuthority(authority: FleetCallerAuthority): boolean {
  if (!authority || typeof authority !== 'object' || !SURFACES.includes(authority.surface)) return false
  if (!validOrigin(authority.origin)) return false
  if (!(authority.caps instanceof Set)) return false
  const surfaceCaps = new Set(FLEET_SURFACE_CAPABILITIES[authority.surface])
  for (const cap of authority.caps) if (!surfaceCaps.has(cap)) return false
  if (authority.machineId !== undefined && !SAFE_TEXT(authority.machineId, 128)) return false
  if (authority.callerProvider !== undefined && (authority.surface !== 'mcp' || !isProviderId(authority.callerProvider))) return false
  if (authority.permissionMode !== undefined && !isAgentPermissionMode(authority.permissionMode)) return false
  const workspace = authority.workspace
  if (workspace !== undefined) {
    if (!SAFE_TEXT(workspace.key, 2048) || !SAFE_TEXT(workspace.cwd, 1024)) return false
    if (workspace.repository !== undefined && !SAFE_TEXT(workspace.repository, 1024)) return false
  }
  if (authority.surface === 'desktop') {
    return authority.origin.kind === 'schedule' || (authority.origin.kind === 'user' && authority.origin.surface === 'desktop')
  }
  if (authority.surface === 'iphone') {
    return authority.origin.kind === 'schedule' || (authority.origin.kind === 'user' && authority.origin.surface === 'iphone')
  }
  if (!workspace || !authority.agent) return false
  if (authority.origin.kind !== 'agent' || authority.origin.sessionKey !== authority.agent.sessionKey) return false
  return authority.agent.hop >= 0 && authority.agent.hop <= SESSION_MESSAGING_LIMITS.maxHop
}

function pathWithin(inner: string, root: string): boolean {
  if (!isAbsolute(inner) || !isAbsolute(root)) return false
  const rel = relative(resolve(root), resolve(inner))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function repositoryAllowed(repository: string, workspace: FleetCallerWorkspace): boolean {
  if (repository.startsWith('/')) return pathWithin(repository, workspace.cwd)
  if (workspace.repository !== undefined && repository === workspace.repository) return true
  return workspace.key === repository
}

export function workspaceRefAllowed(ref: FleetWorkspaceRef, workspace: FleetCallerWorkspace): boolean {
  if (ref.kind === 'path') return pathWithin(ref.path, workspace.cwd)
  return repositoryAllowed(ref.repository, workspace)
}

function workspaceMappingMachineIds(request: FleetRequest): string[] {
  const workspace = request.op === 'schedule.create'
    ? request.draft.workspace
    : request.op === 'schedule.update'
      ? request.patch.workspace
      : request.op === 'machine.select'
        ? request.workspace
        : undefined
  return workspace?.paths ? Object.keys(workspace.paths) : []
}

export function workspaceRefsForSchedule(workspace: ScheduleWorkspace): FleetWorkspaceRef[] {
  const paths = Object.values(workspace.paths ?? {}).map((path): FleetWorkspaceRef => ({ kind: 'path', path }))
  return workspace.kind === 'git_repo'
    ? [{ kind: 'repository', repository: workspace.repository }, ...paths]
    : paths
}

export function workspaceRefsForSessionWorkspace(workspace: FleetSessionWorkspace): FleetWorkspaceRef[] {
  return workspace.kind === 'path'
    ? [{ kind: 'path', path: workspace.path }]
    : [{ kind: 'repository', repository: workspace.repository }]
}

export function workspaceRefsForScheduleRecord(schedule: Schedule): FleetWorkspaceRef[] {
  return workspaceRefsForSchedule(schedule.workspace)
}

export function fleetCapabilityForRequest(request: FleetRequest): FleetCapability {
  switch (request.op) {
    case 'machine.list':
    case 'machine.status':
    case 'machine.workspaces':
    case 'machine.providers':
    case 'machine.select':
      return 'machine.read'
    case 'session.create':
    case 'session.send':
    case 'session.interrupt':
      return 'session.write'
    case 'session.list':
    case 'session.read':
    case 'session.wait':
      return 'session.read'
    case 'schedule.create':
    case 'schedule.update':
    case 'schedule.delete':
      return 'schedule.write'
    case 'schedule.run':
    case 'schedule.stop':
      return 'schedule.run'
    case 'schedule.list':
    case 'schedule.get':
    case 'schedule.history':
      return 'schedule.read'
    case 'notification.list':
      return 'notification.read'
    case 'notification.read':
      return 'notification.write'
  }
}

function requestMachineIds(request: FleetRequest): string[] {
  switch (request.op) {
    case 'machine.select':
      return request.placement.mode === 'auto' ? [] : [...request.placement.machineIds]
    case 'machine.status':
    case 'machine.workspaces':
    case 'machine.providers':
      return [request.machineId]
    case 'session.create':
      return [request.machineId]
    case 'session.list':
    case 'session.read':
    case 'session.send':
    case 'session.wait':
    case 'session.interrupt':
      return request.machineId === undefined ? [] : [request.machineId]
    default:
      return []
  }
}

export function fleetRequestSessionKey(request: FleetRequest): string | undefined {
  if (request.op === 'session.read' || request.op === 'session.send' || request.op === 'session.wait' || request.op === 'session.interrupt') {
    return request.sessionKey
  }
  return undefined
}

export function fleetRequestScheduleId(request: FleetRequest): string | undefined {
  switch (request.op) {
    case 'schedule.get':
    case 'schedule.update':
    case 'schedule.delete':
    case 'schedule.run':
    case 'schedule.history':
    case 'schedule.stop':
      return request.scheduleId
    default:
      return undefined
  }
}

function requestWorkspaceRefs(request: FleetRequest): FleetWorkspaceRef[] {
  switch (request.op) {
    case 'schedule.create':
      return workspaceRefsForSchedule(request.draft.workspace)
    case 'schedule.update':
      return request.patch.workspace === undefined ? [] : workspaceRefsForSchedule(request.patch.workspace)
    case 'machine.select':
      return request.workspace === undefined ? [] : workspaceRefsForSchedule(request.workspace)
    case 'session.create':
      return workspaceRefsForSessionWorkspace(request.workspace)
    case 'session.list':
      return request.cwd === undefined ? [] : [{ kind: 'path', path: request.cwd }]
    default:
      return []
  }
}

function targetWithinWorkspace(
  authority: FleetCallerAuthority,
  request: FleetRequest,
  context: FleetAuthorizationContext
): FleetDenial | null {
  const workspace = authority.workspace
  if (authority.surface !== 'mcp') return null
  if (!workspace) return { ok: false, code: 'invalid_authority', message: 'MCP authority requires a workspace' }
  const denied = (message: string): FleetDenial => ({ ok: false, code: 'workspace_not_allowed', message })
  for (const ref of requestWorkspaceRefs(request)) {
    if (!workspaceRefAllowed(ref, workspace)) return denied('request workspace is outside the caller workspace')
  }
  for (const machineId of workspaceMappingMachineIds(request)) {
    if (!context.pairedMachines.has(machineId)) {
      return { ok: false, code: 'machine_not_paired', message: 'workspace path mapping targets an unpaired machine' }
    }
  }
  const sessionKey = fleetRequestSessionKey(request)
  const sessionMachineId = request.op === 'session.list' || request.op === 'session.read' || request.op === 'session.send' ||
    request.op === 'session.wait' || request.op === 'session.interrupt' ? request.machineId : undefined
  const remoteSession = sessionMachineId !== undefined && sessionMachineId !== authority.machineId
  if (sessionKey !== undefined) {
    if (context.session === undefined) {
      // An explicit remote machine defers the workspace check to the target's own lookup;
      // local targets require a verifiable session workspace here.
      if (!remoteSession) return { ok: false, code: 'target_not_allowed', message: 'session workspace cannot be verified' }
    } else if (context.session !== null) {
      const target = context.session
      const keyMatches = target.workspaceKey !== undefined && target.workspaceKey === workspace.key
      const cwdMatches = target.cwd !== null && pathWithin(target.cwd, workspace.cwd)
      if (!keyMatches && !cwdMatches) return denied('target session is outside the caller workspace')
    }
  }
  const scheduleId = fleetRequestScheduleId(request)
  if (scheduleId !== undefined) {
    if (context.schedule === undefined) return { ok: false, code: 'target_not_allowed', message: 'schedule workspace cannot be verified' }
    if (context.schedule !== null) {
      const refs = context.schedule.workspaceRefs
      if (refs.length === 0 || !refs.every((ref) => workspaceRefAllowed(ref, workspace))) {
        return denied('target schedule is outside the caller workspace')
      }
    }
  }
  return null
}

function unverifiedCallerPermission(): FleetDenial & { code: FleetModelDenialCode } {
  return {
    ok: false, code: 'cross_provider_permission_unsupported',
    message: '无法核对发起方的 Provider 和权限，请确认两台主机均支持跨 Provider 权限检查'
  }
}

export function fleetModelDenial(
  callerProvider: ProviderId | undefined,
  callerMode: AgentPermissionMode | undefined,
  target: FleetModelPlan | FleetModelChoice,
  targetMode = callerMode
): (FleetDenial & { code: FleetModelDenialCode }) | null {
  if (!callerProvider || !callerMode || !targetMode) return unverifiedCallerPermission()
  const choices = 'preferred' in target ? [target.preferred, ...target.fallbacks] : [target]
  for (const { provider } of choices) {
    if (!permissionEffectWithinCaller(callerProvider, callerMode, provider, targetMode)) {
      return {
        ok: false, code: 'permission_wider_than_caller',
        message: `无法确认 ${provider} 的 ${targetMode} 权限在发起方 ${callerProvider} 的 ${callerMode} 权限内`
      }
    }
  }
  return null
}

export function fleetSessionPermissionDenial(authority: FleetCallerAuthority, request: FleetRequest): FleetDenial | null {
  if (authority.surface !== 'mcp') return null
  if (request.op === 'session.create') {
    return fleetModelDenial(authority.callerProvider, authority.permissionMode, request.model)
  }
  // Only the executing host can resolve the effective target of a follow-up.
  if (request.op === 'session.send' && !permissionEffect(authority.callerProvider, authority.permissionMode)) {
    return unverifiedCallerPermission()
  }
  return null
}

export function authorizeFleetRequest(
  authority: FleetCallerAuthority,
  request: FleetRequest,
  context: FleetAuthorizationContext
): FleetAuthorization {
  if (!validFleetAuthority(authority)) return { ok: false, code: 'invalid_authority', message: 'fleet caller authority is invalid' }
  const capability = fleetCapabilityForRequest(request)
  if (!authority.caps.has(capability)) {
    return { ok: false, code: 'capability_denied', message: `fleet caller lacks ${capability}` }
  }
  for (const machineId of requestMachineIds(request)) {
    if (!context.pairedMachines.has(machineId)) {
      return { ok: false, code: 'machine_not_paired', message: 'machine is not a paired fleet peer' }
    }
  }
  const workspaceDenial = targetWithinWorkspace(authority, request, context)
  if (workspaceDenial) return workspaceDenial
  const permissionDenial = fleetSessionPermissionDenial(authority, request)
  if (permissionDenial) return permissionDenial
  const remoteList = request.op === 'session.list' && request.machineId !== undefined && request.machineId !== authority.machineId
  const effective = authority.surface === 'mcp' && request.op === 'session.list' && authority.workspace
    ? {
        ...request,
        scope: 'workspace' as const,
        ...(request.cwd !== undefined ? {} : remoteList ? {} : { cwd: authority.workspace.cwd })
      }
    : request
  return { ok: true, request: effective, origin: authority.origin, capability }
}

const AGENT_FIELDS = ['sessionKey', 'runId', 'hop', 'grantId', 'providerSessionKey'] as const

function parseForwardedAgent(value: unknown): FleetForwardedCaller['agent'] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => !(AGENT_FIELDS as readonly string[]).includes(key))) return null
  if (!SAFE_TEXT(input.sessionKey, 512) || !SAFE_TEXT(input.runId, 512)) return null
  if (typeof input.grantId !== 'string' || input.grantId.length > 512) return null
  if (!Number.isSafeInteger(input.hop) || (input.hop as number) < 0) return null
  if (input.providerSessionKey !== undefined && !SAFE_TEXT(input.providerSessionKey, 512)) return null
  return {
    sessionKey: input.sessionKey,
    runId: input.runId,
    hop: input.hop as number,
    grantId: input.grantId,
    ...(input.providerSessionKey !== undefined ? { providerSessionKey: input.providerSessionKey as string } : {})
  }
}

function parseForwardedWorkspace(value: unknown): FleetCallerWorkspace | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => !['key', 'cwd', 'repository'].includes(key))) return null
  if (!SAFE_TEXT(input.key, 2048) || !SAFE_TEXT(input.cwd, 1024)) return null
  if (input.repository !== undefined && !SAFE_TEXT(input.repository, 1024)) return null
  return {
    key: input.key,
    cwd: input.cwd,
    ...(input.repository !== undefined ? { repository: input.repository as string } : {})
  }
}

/**
 * Rebuilds a caller ceiling from a trusted fleetPeer's forwarded annotation. The peer is
 * authenticated by transport; this only bounds what its originator could have held, never
 * widens it, and refuses chained proxies (hops must be exactly one).
 */
export function createForwardedAuthority(
  claim: unknown,
  input: { machineId: string; maxHop?: number }
): { ok: true; authority: FleetCallerAuthority } | FleetDenial {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    return { ok: false, code: 'invalid_authority', message: 'forwarded caller claim must be an object' }
  }
  const raw = claim as Record<string, unknown>
  const allowed = ['surface', 'origin', 'caps', 'workspace', 'agent', 'hops', 'permissionMode', 'callerProvider']
  if (Object.keys(raw).some((key) => !allowed.includes(key))) {
    return { ok: false, code: 'invalid_authority', message: 'forwarded caller claim has unknown fields' }
  }
  if (raw.hops !== 1) return { ok: false, code: 'hop_limit_exceeded', message: 'chained fleet proxy is not allowed' }
  if (!SURFACES.includes(raw.surface as FleetSurface)) {
    return { ok: false, code: 'invalid_authority', message: 'forwarded caller surface is invalid' }
  }
  const surface = raw.surface as FleetSurface
  if (raw.callerProvider !== undefined && (surface !== 'mcp' || !isProviderId(raw.callerProvider))) {
    return { ok: false, code: 'invalid_authority', message: 'forwarded MCP caller provider is invalid' }
  }
  if (!validOrigin(raw.origin)) return { ok: false, code: 'invalid_authority', message: 'forwarded caller origin is invalid' }
  const origin = raw.origin
  if (!Array.isArray(raw.caps)) return { ok: false, code: 'invalid_authority', message: 'forwarded caller caps must be an array' }
  const surfaceCaps = new Set(FLEET_SURFACE_CAPABILITIES[surface])
  const caps = new Set<FleetCapability>()
  for (const cap of raw.caps) {
    if (!ALL_CAPABILITIES.has(cap as FleetCapability) || !surfaceCaps.has(cap as FleetCapability)) {
      return { ok: false, code: 'invalid_authority', message: 'forwarded caller caps exceed the surface ceiling' }
    }
    caps.add(cap as FleetCapability)
  }
  if (raw.permissionMode !== undefined && !isAgentPermissionMode(raw.permissionMode)) {
    return { ok: false, code: 'invalid_authority', message: 'forwarded caller permission mode is invalid' }
  }
  const permissionMode = raw.permissionMode as AgentPermissionMode | undefined
  const maxHop = input.maxHop ?? SESSION_MESSAGING_LIMITS.maxHop
  if (surface === 'mcp') {
    const workspace = parseForwardedWorkspace(raw.workspace)
    const agent = parseForwardedAgent(raw.agent)
    if (!workspace || !agent) return { ok: false, code: 'invalid_authority', message: 'forwarded MCP caller requires workspace and agent identity' }
    if (origin.kind !== 'agent' || origin.sessionKey !== agent.sessionKey) {
      return { ok: false, code: 'invalid_authority', message: 'forwarded MCP origin must match the active agent session' }
    }
    if (agent.hop + raw.hops > maxHop) {
      return { ok: false, code: 'hop_limit_exceeded', message: 'forwarded MCP caller exceeds the hop limit' }
    }
    return {
      ok: true,
      authority: {
        surface,
        origin,
        caps,
        workspace,
        agent: {
          sessionKey: agent.sessionKey,
          providerSessionKey: agent.providerSessionKey ?? '',
          runId: agent.runId,
          hop: agent.hop + raw.hops,
          grantId: agent.grantId
        },
        machineId: input.machineId,
        maxHop,
        ...(raw.callerProvider !== undefined ? { callerProvider: raw.callerProvider } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {})
      }
    }
  }
  if (raw.workspace !== undefined || raw.agent !== undefined) {
    return { ok: false, code: 'invalid_authority', message: 'user surfaces cannot forward workspace or agent identity' }
  }
  const originMatches = (origin.kind === 'user' && origin.surface === surface) || origin.kind === 'schedule'
  if (!originMatches) return { ok: false, code: 'invalid_authority', message: 'forwarded origin does not match the caller surface' }
  return {
    ok: true,
    authority: {
      surface,
      origin,
      caps,
      machineId: input.machineId,
      maxHop,
      ...(permissionMode !== undefined ? { permissionMode } : {})
    }
  }
}

export function forwardedCallerFromAuthority(authority: FleetCallerAuthority): FleetForwardedCaller {
  return {
    surface: authority.surface,
    origin: authority.origin,
    caps: [...authority.caps],
    ...(authority.workspace ? { workspace: { ...authority.workspace } } : {}),
    ...(authority.agent
      ? {
          agent: {
            sessionKey: authority.agent.sessionKey,
            runId: authority.agent.runId,
            hop: authority.agent.hop,
            grantId: authority.agent.grantId,
            providerSessionKey: authority.agent.providerSessionKey
          }
        }
      : {}),
    ...(authority.permissionMode !== undefined ? { permissionMode: authority.permissionMode } : {}),
    hops: 1
  }
}

export interface FleetResultFilterContext {
  lookupSession?: (sessionKey: string) => Promise<FleetSessionTarget | null> | FleetSessionTarget | null
  lookupSchedule?: (scheduleId: string) => Promise<FleetScheduleTarget | null> | FleetScheduleTarget | null
  pairedMachines?: ReadonlySet<string>
  /** Local machine id, so remote session proofs can tell the local host apart. */
  localId?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function sessionTargetVisible(target: FleetSessionTarget | null | undefined, workspace: FleetCallerWorkspace): boolean {
  if (!target) return false
  if (target.workspaceKey !== undefined && target.workspaceKey === workspace.key) return true
  return target.cwd !== null && pathWithin(target.cwd, workspace.cwd)
}

function scheduleVisible(refs: readonly FleetWorkspaceRef[], workspace: FleetCallerWorkspace): boolean {
  return refs.length > 0 && refs.every((ref) => workspaceRefAllowed(ref, workspace))
}

export interface FleetNotificationTarget {
  scheduleId: string | null
  runId: string | null
  sessionKey: string | null
}

/**
 * A schedule notification may name a session that executed on a paired remote machine, where
 * this host cannot observe the session cwd. Allow it only when the session lookup proves the
 * same schedule and run binding on a paired non-local machine. The notification's visible
 * scheduleId never widens an unrelated session.
 */
function remoteScheduleSessionVisible(
  session: FleetSessionTarget,
  target: FleetNotificationTarget,
  context: FleetResultFilterContext
): boolean {
  if (target.scheduleId === null || target.runId === null) return false
  if (session.scheduleId !== target.scheduleId || session.runId !== target.runId) return false
  if (context.localId === undefined) return false
  if (session.machineId === null || session.machineId === context.localId) return false
  return context.pairedMachines?.has(session.machineId) === true
}

/** True only when every target a notification names resolves inside the caller workspace. */
export async function fleetNotificationTargetVisible(
  target: FleetNotificationTarget,
  workspace: FleetCallerWorkspace,
  context: FleetResultFilterContext
): Promise<boolean> {
  if (target.scheduleId !== null) {
    if (!context.lookupSchedule) return false
    const schedule = await context.lookupSchedule(target.scheduleId)
    if (!schedule || !scheduleVisible(schedule.workspaceRefs, workspace)) return false
  }
  if (target.sessionKey !== null) {
    if (!context.lookupSession) return false
    const session = await context.lookupSession(target.sessionKey)
    const visible = sessionTargetVisible(session, workspace) ||
      (session !== null && remoteScheduleSessionVisible(session, target, context))
    if (!visible) return false
  }
  return target.scheduleId !== null || target.sessionKey !== null
}

export function fleetSessionRowVisible(row: unknown, workspace: FleetCallerWorkspace): boolean {
  if (!isRecord(row)) return false
  const cwd = typeof row.cwd === 'string' ? row.cwd : null
  return cwd !== null && pathWithin(cwd, workspace.cwd)
}

/**
 * Remote session lists are already authorized and filtered by the target machine against
 * its mapped workspace. The caller only validates target-machine provenance and a safe
 * mapped path without re-applying its local workspace root.
 */
export function fleetRemoteSessionRowVisible(row: unknown, machineId: string): boolean {
  if (!isRecord(row)) return false
  if (typeof row.sessionKey !== 'string' || row.sessionKey.length === 0 || row.sessionKey.length > 512 || row.sessionKey.includes('\0')) {
    return false
  }
  if (row.machineId !== machineId) return false
  const cwd = row.cwd
  return typeof cwd === 'string' && cwd.length > 0 && cwd.length <= 1024 && !cwd.includes('\0') &&
    isAbsolute(cwd) && resolve(cwd) === cwd
}

function sanitizeRemoteSessionRow(row: unknown, machineId: string): Record<string, unknown> | null {
  if (!fleetRemoteSessionRowVisible(row, machineId)) return null
  const source = row as Record<string, unknown>
  const sanitized: Record<string, unknown> = {
    sessionKey: source.sessionKey,
    cwd: source.cwd,
    machineId: source.machineId
  }
  for (const field of ['title', 'provider', 'profile', 'activeRunId', 'lastRunOutcome'] as const) {
    if (field in source) {
      const value = source[field]
      if (value !== null && typeof value !== 'string') return null
      sanitized[field] = value
    }
  }
  for (const field of ['pendingQuestions', 'revSeq'] as const) {
    if (field in source) {
      const value = source[field]
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
      sanitized[field] = value
    }
  }
  return sanitized
}

export function validateFleetRemoteSessionListPage(value: unknown, machineId: string): {
  sessions: unknown[]
  nextCursor: string | null
  total: number
} {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw workspaceListMalformed()
  let nextCursor: string | null = null
  if (value.nextCursor !== null) {
    if (typeof value.nextCursor !== 'string' || value.nextCursor.length === 0 || value.nextCursor.length > 512 ||
      !/^[A-Za-z0-9_-]+$/.test(value.nextCursor)) {
      throw workspaceListMalformed()
    }
    nextCursor = value.nextCursor
  }
  const total = value.total
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total < value.sessions.length) {
    throw workspaceListMalformed()
  }
  const sessions: unknown[] = []
  for (const row of value.sessions) {
    const sanitized = sanitizeRemoteSessionRow(row, machineId)
    if (!sanitized) {
      throw Object.assign(new Error('fleet list included rows outside the target machine workspace'), {
        code: 'workspace_not_allowed'
      })
    }
    sessions.push(sanitized)
  }
  return { sessions, nextCursor, total }
}

export function fleetScheduleRowVisible(schedule: unknown, workspace: FleetCallerWorkspace): boolean {
  if (!isRecord(schedule) || !isRecord(schedule.workspace)) return false
  try {
    return scheduleVisible(workspaceRefsForSchedule(schedule.workspace as unknown as ScheduleWorkspace), workspace)
  } catch {
    return false
  }
}

export async function fleetNotificationVisible(
  notification: unknown,
  workspace: FleetCallerWorkspace,
  context: FleetResultFilterContext
): Promise<boolean> {
  if (!isRecord(notification)) return false
  return await fleetNotificationTargetVisible(
    {
      scheduleId: typeof notification.scheduleId === 'string' ? notification.scheduleId : null,
      runId: typeof notification.runId === 'string' ? notification.runId : null,
      sessionKey: typeof notification.sessionKey === 'string' ? notification.sessionKey : null
    },
    workspace,
    context
  )
}

function workspaceListLeak(): Error {
  return Object.assign(new Error('fleet list included rows outside the caller workspace'), {
    code: 'workspace_not_allowed'
  })
}

function workspaceListMalformed(): Error {
  return Object.assign(new Error('fleet list returned a malformed page'), {
    code: 'handler_failed'
  })
}

async function filterNotifications(
  value: unknown,
  workspace: FleetCallerWorkspace,
  context: FleetResultFilterContext,
  list: boolean
): Promise<unknown> {
  if (!isRecord(value) || !Array.isArray(value.notifications)) throw workspaceListMalformed()
  const notifications: unknown[] = []
  for (const notification of value.notifications) {
    if (await fleetNotificationVisible(notification, workspace, context)) notifications.push(notification)
  }
  if (notifications.length === value.notifications.length) return value
  // Production list routes scope before paginating and counting. A list page that still
  // withholds rows is refused instead of guessing totals or leaking host cursors.
  if (list) throw workspaceListLeak()
  return { ...value, notifications }
}

/**
 * Defense in depth for MCP callers. Production list routes scope by workspace before paginating
 * and counting, so a list page that still contains rows outside the caller workspace is refused
 * instead of guessing totals or exposing host cursors. Other responses drop unprovable rows.
 */
export async function filterFleetResultForAuthority(
  authority: FleetCallerAuthority,
  request: FleetRequest,
  result: unknown,
  context: FleetResultFilterContext
): Promise<unknown> {
  if (authority.surface !== 'mcp') return result
  const workspace = authority.workspace
  if (!workspace) return result
  const scopedList =
    request.op === 'session.list' ||
    request.op === 'schedule.list' ||
    request.op === 'notification.list' ||
    request.op === 'notification.read'
  if (!isRecord(result)) {
    if (scopedList) throw workspaceListMalformed()
    return result
  }
  if (request.op === 'machine.list' && Array.isArray(result.machines) && context.pairedMachines) {
    const machines = result.machines.filter((machine) => isRecord(machine) && typeof machine.id === 'string' && context.pairedMachines!.has(machine.id))
    return { ...result, machines }
  }
  if (request.op === 'session.list') {
    if (!Array.isArray(result.sessions)) throw workspaceListMalformed()
    if (request.machineId !== undefined && request.machineId !== authority.machineId) {
      return validateFleetRemoteSessionListPage(result, request.machineId)
    }
    const sessions = result.sessions.filter((row) => fleetSessionRowVisible(row, workspace))
    if (sessions.length === result.sessions.length) return result
    throw workspaceListLeak()
  }
  if (request.op === 'schedule.list') {
    if (!Array.isArray(result.schedules)) throw workspaceListMalformed()
    const schedules = result.schedules.filter((schedule) => fleetScheduleRowVisible(schedule, workspace))
    if (schedules.length === result.schedules.length) return result
    throw workspaceListLeak()
  }
  if (request.op === 'notification.list') return filterNotifications(result, workspace, context, true)
  if (request.op === 'notification.read') return filterNotifications(result, workspace, context, false)
  if (request.op === 'machine.workspaces' && Array.isArray(result.workspaces)) {
    const workspaces = result.workspaces.filter((entry) => {
      if (!isRecord(entry) || typeof entry.path !== 'string') return false
      return pathWithin(entry.path, workspace.cwd)
    })
    return { ...result, workspaces }
  }
  if (request.op === 'machine.status' && isRecord(result.status) && Array.isArray(result.status.workspaces)) {
    const status = result.status
    const rawWorkspaces = status.workspaces as unknown[]
    const workspaces = rawWorkspaces.filter((entry) => {
      if (!isRecord(entry) || typeof entry.path !== 'string') return false
      return pathWithin(entry.path, workspace.cwd)
    })
    return { ...result, status: { ...status, workspaces } }
  }
  return result
}
