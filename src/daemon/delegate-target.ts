import type { CapabilityEnvelope, ProviderContext, ProviderDescriptor } from '../shared/provider'
import type { AgentModelOption, AgentRunControlCatalog } from '../shared/runtime'
import { isAgentPermissionMode } from '../shared/runtime-types'
import { permissionEscalationMessage, permissionWithinCaller, supportedPermissionModes } from '../shared/permission-policy'
import { runtimeProviderForProviderId } from '../shared/runtime-provider'
import { profileProviderId, type PiAgentProfile } from '../main/pi-agent-profiles'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { SessionDelegateTarget, SessionDelegateTargetModel } from '../shared/session-delegation'
import {
  availableTargetModes,
  parentSelection,
  resolveDelegationIdentity,
  type SessionDelegateDeps,
  type SessionDelegateTargetResolution,
  type SessionDelegateTargetResolverInput
} from './session-delegation'
import { workspaceKeyForCwd } from './workspace-key'

type ProfileProviderId = 'pi' | 'rotom'

export interface DelegateTargetProfileCatalog {
  resolve(providerId: ProfileProviderId, id: string): Promise<PiAgentProfile | undefined>
  /** Optional single refresh of the host's profile catalog after an explicit target misses. */
  refresh?(providerId: ProfileProviderId): Promise<void>
}

export interface DelegateTargetResolverDeps {
  sink: () => EventSink
  registry: () => {
    describe(): Promise<ProviderDescriptor[]>
    runControls(context: ProviderContext): Promise<CapabilityEnvelope<AgentRunControlCatalog>>
  }
  profiles: DelegateTargetProfileCatalog
  /** Host-wrapped control read (Provider operation gate); defaults to the registry read. */
  controls?: (context: ProviderContext) => Promise<CapabilityEnvelope<AgentRunControlCatalog>>
  /** Canonical host workspace authorization for the caller's directory. */
  authorizeWorkspace?: (cwd: string) => string
  workspaceKeyFor?: (cwd: string | null) => string
}

type ModelFailure =
  | { ok: false; code: 'model_unavailable' | 'model_selection_required' | 'effort_unavailable'; message: string; availableModels?: readonly string[] }
type ModelChoice = { ok: true; model?: SessionDelegateTargetModel; option?: AgentModelOption; effort?: string }

function unavailable(message: string): SessionDelegateTargetResolution {
  return { ok: false, code: 'provider_unavailable', message }
}

function modelIds(catalog: AgentRunControlCatalog | undefined): string[] {
  return [...new Set((catalog?.models ?? []).map((option) => option.model.id))]
}

function validateEffort(option: AgentModelOption | undefined, effort: string): string | null {
  if (!option) return null
  if (option.efforts.length === 0) return `模型 "${option.model.id}" 不支持 effort "${effort}"`
  if (option.efforts.some((candidate) => candidate.id === effort)) return null
  return `模型 "${option.model.id}" 不支持 effort "${effort}"（可用：${option.efforts.map((candidate) => candidate.id).join(' / ')}）`
}

/**
 * Resolve one delegated target against the host's real Provider registry, Profiles, workspace and
 * run-control catalog. Only the caller's permission ceiling is inherited; a cross-Profile target
 * uses its own catalog default and never guesses the first model when the default is ambiguous.
 */
export function createDelegateTargetResolver(
  deps: DelegateTargetResolverDeps
): NonNullable<SessionDelegateDeps['resolveTarget']> {
  return async (input: SessionDelegateTargetResolverInput): Promise<SessionDelegateTargetResolution> => {
    const { request, callerSession, callerRun, callerMode } = input
    const sink = deps.sink()
    const callerProvider = callerRun.provider ?? callerSession.provider ?? null
    const callerProfile = callerRun.profile !== undefined ? callerRun.profile : callerSession.profile ?? null
    const identity = resolveDelegationIdentity(request, callerProvider, callerProfile)
    if (!identity.ok) return identity
    const { providerId, profile, sameProfile } = identity

    let descriptors: ProviderDescriptor[]
    try {
      descriptors = await deps.registry().describe()
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : `目标 Provider "${providerId}" 不可用`)
    }
    const descriptor = descriptors.find((candidate) => candidate.id === providerId)
    if (!descriptor) return unavailable(`目标 Provider "${providerId}" 未注册`)
    if (!descriptor.available) {
      return unavailable(descriptor.disabledReason ?? descriptor.unavailableReason ?? `目标 Provider "${providerId}" 不可用`)
    }

    if (providerId === 'pi' || providerId === 'rotom') {
      const resolveProfile = async (): Promise<PiAgentProfile | undefined> => {
        try {
          return await deps.profiles.resolve(providerId, profile!)
        } catch {
          return undefined
        }
      }
      let resolved = await resolveProfile()
      if (!resolved && deps.profiles.refresh) {
        try {
          await deps.profiles.refresh(providerId)
        } catch {
          // A failed refresh keeps the original refusal.
        }
        // Recheck only the originally requested target.
        resolved = await resolveProfile()
      }
      if (!resolved || resolved.id !== profile || profileProviderId(resolved) !== providerId) {
        return unavailable(`目标 Agent Profile "${profile}" 在宿主不可用`)
      }
    }

    const cwd = callerSession.cwd ?? callerRun.cwd
    if (!cwd) return { ok: false, code: 'invalid_request', message: '发起会话没有工作区' }
    if (deps.authorizeWorkspace) {
      try {
        // Authorization may return the canonical directory when the stored session cwd is an
        // authorized alias; acceptance keeps the raw session cwd so both sides still match.
        deps.authorizeWorkspace(cwd)
      } catch {
        return { ok: false, code: 'workspace_not_authorized', message: '委派目标目录未授权或不可用' }
      }
    }
    const workspaceKey = (deps.workspaceKeyFor ?? workspaceKeyForCwd)(cwd)
    if (!workspaceKey) return { ok: false, code: 'invalid_request', message: '无法确认发起会话工作区' }

    const context: ProviderContext = {
      providerId,
      cwd,
      ...(profile ? { agentProfileId: profile } : {})
    }
    let envelope: CapabilityEnvelope<AgentRunControlCatalog>
    try {
      envelope = await (deps.controls ?? ((target) => deps.registry().runControls(target)))(context)
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : `目标 Provider "${providerId}" 运行目录不可用`)
    }
    if (envelope.state !== 'ready' || !envelope.data) {
      return unavailable(envelope.reason ?? `目标 Provider "${providerId}" 运行目录不可用`)
    }
    const catalog = envelope.data

    const catalogModes = catalog.permissions.map((option) => option.id).filter(isAgentPermissionMode)
    const supported = availableTargetModes(catalogModes.length > 0 ? catalogModes : supportedPermissionModes(providerId), input.threadPermission)
    if (supported.length === 0) return unavailable(`目标 Provider "${providerId}" 没有可证明的权限档位`)
    const permission = permissionWithinCaller(callerMode, supported, { callerProvider, targetProvider: providerId })
    if (!permission.ok) {
      return {
        ok: false,
        code: 'permission_mode_escalation_denied',
        message: permissionEscalationMessage(callerMode, supported),
        availablePermissionModes: permission.supported
      }
    }

    const choice = chooseModelAndEffort(catalog, request.model, request.effort, {
      sameProfile: sameProfile && !input.threadPermission,
      inherited: input.threadPermission ? {} : parentSelection(sink, input.callerRunId)
    })
    if (!choice.ok) return choice

    const target: SessionDelegateTarget = {
      providerId,
      agentProfileId: profile,
      runtimeProvider: descriptor.runtimeProvider ?? runtimeProviderForProviderId(providerId),
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      permissionMode: permission.mode,
      cwd,
      workspaceKey
    }
    return { ok: true, target }
  }
}

function chooseModelAndEffort(
  catalog: AgentRunControlCatalog,
  requestedModel: SessionDelegateTargetModel | undefined,
  requestedEffort: string | undefined,
  context: {
    sameProfile: boolean
    inherited: { model?: SessionDelegateTargetModel; effort?: string }
  }
): ModelChoice | ModelFailure {
  const models = catalog.models
  const availableModels = modelIds(catalog)
  if (models.length === 0) {
    return { ok: false, code: 'model_unavailable', message: '目标 Provider/Profile 的宿主目录没有可用模型', availableModels }
  }
  const inheritedModel = requestedModel === undefined && context.sameProfile ? context.inherited.model : undefined
  let model: SessionDelegateTargetModel | undefined
  let option: AgentModelOption | undefined
  let autoDefault = false

  if (requestedModel ?? inheritedModel) {
    const wanted = (requestedModel ?? inheritedModel)!
    const byId = models.filter((candidate) => candidate.model.id === wanted.id)
    if (byId.length === 0) {
      return {
        ok: false, code: 'model_unavailable',
        message: requestedModel === undefined
          ? `发起会话的模型 "${wanted.id}" 未在目标目录中提供`
          : `模型 "${wanted.id}" 未在目标 Provider 提供`,
        availableModels
      }
    }
    let candidates = wanted.providerId
      ? byId.filter((candidate) => candidate.model.providerId === wanted.providerId)
      : byId
    if (wanted.providerId && candidates.length === 0) {
      // A single-upstream catalog (Claude/Codex/Qoder/Antigravity) does not label its models;
      // only a catalog that actually names upstreams can refuse a mismatched upstream.
      if (byId.every((candidate) => candidate.model.providerId === undefined)) candidates = byId
      else {
        return {
          ok: false, code: 'model_unavailable',
          message: `模型 "${wanted.id}" 不属于上游 "${wanted.providerId}"`,
          availableModels
        }
      }
    }
    const keys = new Set(candidates.map((candidate) => `${candidate.model.providerId ?? ''}\0${candidate.model.id}`))
    if (keys.size > 1) {
      return {
        ok: false, code: 'model_selection_required',
        message: `模型 "${wanted.id}" 存在多个上游，请显式指定 model.providerId`,
        availableModels
      }
    }
    option = candidates[0]
    model = {
      id: option!.model.id,
      ...(option!.model.providerId
        ? { providerId: option!.model.providerId }
        : wanted.providerId ? { providerId: wanted.providerId } : {})
    }
  } else {
    const defaults = models.filter((candidate) => candidate.isDefault)
    if (defaults.length === 1 || models.length === 1) {
      option = defaults.length === 1 ? defaults[0] : models[0]
      autoDefault = true
      model = {
        id: option!.model.id,
        ...(option!.model.providerId ? { providerId: option!.model.providerId } : {})
      }
    } else {
      return {
        ok: false, code: 'model_selection_required',
        message: '目标 Provider/Profile 没有唯一默认模型，请显式指定 model',
        availableModels
      }
    }
  }

  const inheritedEffort = requestedEffort === undefined && requestedModel === undefined && context.sameProfile
    ? context.inherited.effort
    : undefined
  let effort = requestedEffort ?? inheritedEffort
  if (effort === undefined && autoDefault && option) {
    effort = option.efforts.find((candidate) => candidate.isDefault)?.id
  }
  if (effort !== undefined) {
    if (!option) {
      return { ok: false, code: 'effort_unavailable', message: `目标 Provider/Profile 的宿主目录无法验证 effort "${effort}"` }
    }
    const problem = validateEffort(option, effort)
    if (problem) {
      return { ok: false, code: 'effort_unavailable', message: problem }
    }
  }
  return {
    ok: true,
    ...(model ? { model } : {}),
    ...(option ? { option } : {}),
    ...(effort ? { effort } : {})
  }
}
