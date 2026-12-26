import { isProviderId, type ProviderId } from './provider.js'
import { AGENT_PERMISSION_MODES, isAgentPermissionMode, type AgentPermissionMode } from './runtime-types.js'

type GatingLevel = 0 | 1 | 2

export interface PermissionEffect {
  readonly edits: GatingLevel
  readonly commands: GatingLevel
  readonly network: GatingLevel
  readonly sandbox: 0 | 1
  readonly reviewer?: string
}

type PermissionEffects = Readonly<Partial<Record<AgentPermissionMode, PermissionEffect>>>

const PROVIDER_PERMISSION_EFFECTS: Readonly<Record<ProviderId, PermissionEffects>> = {
  claude: {
    default: { edits: 0, commands: 0, network: 0, sandbox: 1 },
    auto_accept_edits: { edits: 2, commands: 0, network: 0, sandbox: 1 },
    auto_review: { edits: 1, commands: 1, network: 1, sandbox: 1, reviewer: 'claude' },
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  qoder: {
    default: { edits: 0, commands: 0, network: 0, sandbox: 1 },
    auto_accept_edits: { edits: 2, commands: 0, network: 0, sandbox: 1 },
    auto_review: { edits: 1, commands: 1, network: 1, sandbox: 1, reviewer: 'qoder' },
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  codex: {
    default: { edits: 2, commands: 0, network: 0, sandbox: 0 },
    auto_review: { edits: 2, commands: 1, network: 0, sandbox: 0, reviewer: 'codex' },
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  opencode: {
    default: { edits: 0, commands: 0, network: 0, sandbox: 1 },
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  pi: {
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  antigravity: {
    default: { edits: 0, commands: 0, network: 0, sandbox: 1 },
    auto_accept_edits: { edits: 2, commands: 0, network: 0, sandbox: 1 },
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  },
  rotom: {
    full_access: { edits: 2, commands: 2, network: 2, sandbox: 1 }
  }
}

export function supportedPermissionModes(providerId: string): readonly AgentPermissionMode[] {
  if (!isProviderId(providerId)) return []
  return AGENT_PERMISSION_MODES.filter((mode) => PROVIDER_PERMISSION_EFFECTS[providerId][mode] !== undefined)
}

export function defaultPermissionMode(providerId: string | null | undefined): AgentPermissionMode | null {
  if (typeof providerId !== 'string') return null
  const supported = supportedPermissionModes(providerId)
  if (supported.includes('default')) return 'default'
  return supported.length === 1 ? supported[0]! : null
}

export function permissionEffect(
  providerId: string | null | undefined,
  mode: AgentPermissionMode | null | undefined
): PermissionEffect | undefined {
  if (!isProviderId(providerId) || !isAgentPermissionMode(mode)) return undefined
  return PROVIDER_PERMISSION_EFFECTS[providerId][mode]
}

function effectWithinCaller(caller: PermissionEffect, target: PermissionEffect): boolean {
  if (target.edits > caller.edits ||
      target.commands > caller.commands ||
      target.network > caller.network ||
      target.sandbox > caller.sandbox) {
    return false
  }
  if (target.reviewer && caller.reviewer && target.reviewer !== caller.reviewer) return false
  return true
}

export function permissionEffectWithinCaller(
  callerProvider: string | null | undefined,
  callerMode: AgentPermissionMode,
  targetProvider: string | null | undefined,
  targetMode: AgentPermissionMode
): boolean {
  const caller = permissionEffect(callerProvider, callerMode)
  const target = permissionEffect(targetProvider, targetMode)
  return Boolean(caller && target && effectWithinCaller(caller, target))
}

export type PermissionAdmission =
  | { ok: true; mode: AgentPermissionMode }
  | { ok: false; available: readonly AgentPermissionMode[]; supported: readonly AgentPermissionMode[] }

export interface PermissionPolicyContext {
  callerProvider: string | null
  targetProvider: string | null
}

export function permissionWithinCaller(
  callerMode: AgentPermissionMode,
  supported: readonly AgentPermissionMode[],
  context: PermissionPolicyContext
): PermissionAdmission {
  const ordered = AGENT_PERMISSION_MODES.filter((mode) => supported.includes(mode))
  const callerEffect = permissionEffect(context.callerProvider, callerMode)
  const eligible = ordered.filter((mode) => {
    if (!callerEffect) return false
    const targetEffect = permissionEffect(context.targetProvider, mode)
    return Boolean(targetEffect && effectWithinCaller(callerEffect, targetEffect))
  })
  if (eligible.length === 0) return { ok: false, available: ordered, supported: ordered }
  return { ok: true, mode: eligible[eligible.length - 1]! }
}

export function permissionEscalationMessage(
  callerMode: AgentPermissionMode,
  supported: readonly AgentPermissionMode[]
): string {
  return supported.length > 0
    ? `目标 Provider 没有不超过发起方 "${callerMode}" 的可用权限档位（可用：${supported.join(' / ')}），拒绝提权`
    : `目标 Provider 没有可用于发起方 "${callerMode}" 的权限档位`
}
