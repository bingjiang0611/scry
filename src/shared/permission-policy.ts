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
