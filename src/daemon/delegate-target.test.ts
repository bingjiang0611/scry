import { describe, expect, it } from 'vitest'
import type { CapabilityEnvelope, ProviderContext, ProviderDescriptor } from '../shared/provider'
import type { AgentEffortOption, AgentModelOption, AgentPermissionMode, AgentRunControlCatalog } from '../shared/runtime'
import { profileProviderId, type PiAgentProfile } from '../main/pi-agent-profiles'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { SessionDelegateRequest } from '../shared/session-delegation'
import type { SessionDelegateTargetResolverInput } from './session-delegation'
import { createDelegateTargetResolver } from './delegate-target'
import { permissionWithinCaller, supportedPermissionModes } from '../shared/permission-policy'

const CWD = '/work/repo'
const PI_PROFILE = 'pi:1111111111111111'
const PI_OTHER = 'pi:2222222222222222'
const ROTOM_CUSTOM = 'rotom:3333333333333333'

function profile(id: string, providerId: 'pi' | 'rotom'): PiAgentProfile {
  return {
    id, label: `${providerId} ${id}`, executable: `/usr/local/bin/${providerId}`,
    ...(providerId === 'rotom' ? { providerId: 'rotom' as const } : {})
  }
}

function permission(id: AgentPermissionMode) {
  return { id, label: id, description: id }
}

function effort(id: string, isDefault = false): AgentEffortOption {
  return { id, label: id, ...(isDefault ? { isDefault: true } : {}) }
}

function model(id: string, providerId?: string, options: { isDefault?: boolean; efforts?: AgentEffortOption[] } = {}): AgentModelOption {
  return {
    model: { id, ...(providerId ? { providerId } : {}) },
    label: id,
    ...(options.isDefault ? { isDefault: true } : {}),
    efforts: options.efforts ?? [effort('low')]
  }
}

function descriptor(id: ProviderDescriptor['id'], runtimeProvider: ProviderDescriptor['runtimeProvider'], available = true): ProviderDescriptor {
  return {
    id, label: id, runtimeProvider, transport: 'fixture', available,
    capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' }
  }
}

function envelope(providerId: ProviderContext['providerId'], catalog: AgentRunControlCatalog): CapabilityEnvelope<AgentRunControlCatalog> {
  return { providerId, mode: 'read', state: 'ready', data: catalog, observedAt: 1 }
}

function parentSink(detail: Record<string, unknown> | undefined): EventSink {
  const body = detail === undefined ? undefined : {
    storage: 'inline' as const, sha256: 'a'.repeat(64), bytes: 1,
    inline: JSON.stringify(detail)
  }
  return {
    getRun: (runId: string) => runId === 'parent-run'
      ? { runId: 'parent-run', body }
      : undefined,
    bodyStore: { readBody: () => Buffer.from(JSON.stringify(detail ?? {}), 'utf8') }
  } as unknown as EventSink
}

function input(overrides: Omit<Partial<SessionDelegateTargetResolverInput>, 'request'> & {
  request?: Partial<SessionDelegateRequest>
  callerProvider?: string | null
  callerProfile?: string | null
  callerMode?: AgentPermissionMode
} = {}): SessionDelegateTargetResolverInput {
  const callerProvider = overrides.callerProvider === undefined ? 'pi' : overrides.callerProvider
  const callerProfile = overrides.callerProfile === undefined ? PI_PROFILE : overrides.callerProfile
  return {
    caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run', hop: 0, grantId: '' },
    callerRunId: 'parent-run',
    callerMode: overrides.callerMode ?? 'full_access',
    callerSession: { sessionKey: 'parent', provider: callerProvider, profile: callerProfile, cwd: CWD },
    callerRun: { runId: 'parent-run', provider: callerProvider, profile: callerProfile, cwd: CWD },
    request: { clientRequestId: 'r1', task: 'do work', ...(overrides.request ?? {}) }
  }
}

function resolver(options: {
  descriptors?: ProviderDescriptor[]
  catalogs?: Partial<Record<ProviderDescriptor['id'], AgentRunControlCatalog | CapabilityEnvelope<AgentRunControlCatalog>>>
  profiles?: Record<string, PiAgentProfile>
  parentDetail?: Record<string, unknown>
  authorizeWorkspace?: (cwd: string) => string
  resolveProfile?: (providerId: 'pi' | 'rotom', id: string) => Promise<PiAgentProfile | undefined>
} = {}) {
  const descriptors = options.descriptors ?? [
    descriptor('pi', 'pi_rpc'),
    descriptor('rotom', 'pi_rpc'),
    descriptor('opencode', 'opencode_server'),
    descriptor('codex', 'codex_cli')
  ]
  const catalogs = options.catalogs ?? {}
  const profiles = options.profiles ?? {
    [PI_PROFILE]: profile(PI_PROFILE, 'pi'),
    [PI_OTHER]: profile(PI_OTHER, 'pi'),
    'rotom:default': profile('rotom:default', 'rotom'),
    [ROTOM_CUSTOM]: profile(ROTOM_CUSTOM, 'rotom')
  }
  const contexts: ProviderContext[] = []
  const runControls = async (context: ProviderContext) => {
    contexts.push(context)
    const value = catalogs[context.providerId]
    if (!value) throw new Error(`no catalog for ${context.providerId}`)
    return 'state' in value ? value : envelope(context.providerId, value)
  }
  const resolve = async (providerId: 'pi' | 'rotom', id: string): Promise<PiAgentProfile | undefined> => {
    if (options.resolveProfile) return options.resolveProfile(providerId, id)
    const found = profiles[id]
    return found && profileProviderId(found) === providerId ? found : undefined
  }
  return {
    contexts,
    resolveTarget: createDelegateTargetResolver({
      sink: () => parentSink(options.parentDetail),
      registry: () => ({ describe: async () => descriptors, runControls }),
      profiles: { resolve },
      ...(options.authorizeWorkspace ? { authorizeWorkspace: options.authorizeWorkspace } : {})
    })
  }
}

describe('createDelegateTargetResolver', () => {
  it.each(['pi:rotom', 'pi:default'])('never probes a history-only profile for a new delegated turn (%s)', async (id) => {
    const profiles = { [id]: profile(id, 'pi') }
    const { resolveTarget, contexts } = resolver({
      profiles,
      catalogs: { pi: {
        models: [model('model-a', 'upstream-a', { isDefault: true })],
        permissions: [permission('full_access')]
      } }
    })
    expect(await resolveTarget(input({ request: { providerId: 'pi', agentProfileId: id } })))
      .toMatchObject({ ok: false, code: 'provider_unavailable' })
    expect(await resolveTarget(input({ callerProfile: id }))).toMatchObject({ ok: false, code: 'provider_unavailable' })
    expect(contexts).toHaveLength(0)
  })

  it('resolves caller provider, profile and inherited selection from the active run before the session projection', async () => {
    const { resolveTarget } = resolver({
      parentDetail: { modelId: 'active-model', effort: 'medium' },
      catalogs: {
        codex: {
          models: [
            model('active-model', undefined, { efforts: [effort('low'), effort('medium')] }),
            model('other-model')
          ],
          permissions: [permission('full_access')]
        }
      }
    })
    const result = await resolveTarget({
      ...input({ request: { providerId: 'codex' } }),
      callerSession: { sessionKey: 'parent', provider: 'claude', profile: null, cwd: CWD },
      callerRun: { runId: 'parent-run', provider: 'codex', profile: null, cwd: CWD }
    })
    expect(result).toMatchObject({
      ok: true,
      target: { providerId: 'codex', model: { id: 'active-model' }, effort: 'medium' }
    })
  })

  it('keeps an explicit empty active-run profile instead of inheriting the overwritten session profile', async () => {
    const { resolveTarget } = resolver({
      catalogs: {
        rotom: {
          models: [model('rotom-default', 'rotom-upstream', { isDefault: true })],
          permissions: [permission('full_access')]
        }
      }
    })
    const result = await resolveTarget({
      ...input({ request: { providerId: 'rotom' } }),
      callerSession: { sessionKey: 'parent', provider: 'rotom', profile: ROTOM_CUSTOM, cwd: CWD },
      callerRun: { runId: 'parent-run', provider: 'rotom', profile: null, cwd: CWD }
    })
    expect(result).toMatchObject({ ok: true, target: { providerId: 'rotom', agentProfileId: 'rotom:default' } })
  })

  it('inherits the parent model, upstream and effort only for the same registered Profile', async () => {
    const { resolveTarget, contexts } = resolver({
      parentDetail: { modelId: 'parent-model', modelProviderId: 'upstream-a', effort: 'medium' },
      catalogs: {
        pi: {
          models: [
            model('parent-model', 'upstream-a', { efforts: [effort('low'), effort('medium')] }),
            model('other-model', 'upstream-b', { isDefault: true })
          ],
          permissions: [permission('full_access'), permission('default')]
        }
      }
    })
    const result = await resolveTarget(input({ request: { providerId: 'pi', agentProfileId: PI_PROFILE } }))
    expect(result).toMatchObject({
      ok: true,
      target: {
        providerId: 'pi', agentProfileId: PI_PROFILE, runtimeProvider: 'pi_rpc',
        model: { id: 'parent-model', providerId: 'upstream-a' }, effort: 'medium',
        permissionMode: 'full_access', cwd: CWD
      }
    })
    expect(contexts).toEqual([{ providerId: 'pi', cwd: CWD, agentProfileId: PI_PROFILE }])
  })

  it('keeps a resumed thread at its admitted mode even when the parent could authorize more', async () => {
    const { resolveTarget } = resolver({
      catalogs: { codex: { models: [model('m', 'upstream', { isDefault: true })],
        permissions: [permission('default'), permission('full_access')] } }
    })
    const request = input({ callerProvider: 'codex', callerProfile: null })
    const followup = { ...request, threadPermission: 'default' as const }
    expect(await resolveTarget(followup)).toMatchObject({ ok: true, target: { permissionMode: 'default' } })
    expect(await resolveTarget(request)).toMatchObject({ ok: true, target: { permissionMode: 'full_access' } })
    expect(await resolveTarget({ ...request, callerMode: 'default', threadPermission: 'full_access' }))
      .toMatchObject({ ok: false, code: 'permission_mode_escalation_denied' })
    const removed = resolver({ catalogs: { codex: {
      models: [model('m', 'upstream', { isDefault: true })], permissions: [permission('full_access')]
    } } })
    expect(await removed.resolveTarget(followup)).toMatchObject({ ok: false })
  })

  it('inherits the parent selection for a same-Provider Rotom caller with no stored profile', async () => {
    const { resolveTarget } = resolver({
      parentDetail: { modelId: 'parent-model', modelProviderId: 'upstream-a', effort: 'medium' },
      catalogs: {
        rotom: {
          models: [
            model('parent-model', 'upstream-a', { efforts: [effort('low'), effort('medium')] }),
            model('other-model', 'upstream-b', { isDefault: true })
          ],
          permissions: [permission('full_access'), permission('default')]
        }
      }
    })
    const result = await resolveTarget(input({
      callerProvider: 'rotom', callerProfile: null, request: { providerId: 'rotom' }
    }))
    expect(result).toMatchObject({
      ok: true,
      target: {
        providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc',
        model: { id: 'parent-model', providerId: 'upstream-a' }, effort: 'medium',
        permissionMode: 'full_access', cwd: CWD
      }
    })
  })

  it('uses the target default for a cross-Profile target without copying the parent selection', async () => {
    const { resolveTarget } = resolver({
      parentDetail: { modelId: 'parent-model', modelProviderId: 'upstream-a', effort: 'medium' },
      catalogs: {
        rotom: {
          models: [
            model('parent-model', 'upstream-a', { efforts: [effort('low')] }),
            model('rotom-default', 'rotom-upstream', { isDefault: true, efforts: [effort('low'), effort('high', true)] })
          ],
          permissions: [permission('full_access')]
        }
      }
    })
    const result = await resolveTarget(input({
      request: { providerId: 'rotom', agentProfileId: 'rotom:default' }
    }))
    expect(result).toMatchObject({
      ok: true,
      target: {
        providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc',
        model: { id: 'rotom-default', providerId: 'rotom-upstream' }, effort: 'high', permissionMode: 'full_access'
      }
    })
  })

  it('accepts a custom Rotom Profile default and rejects a custom profile that the host does not resolve', async () => {
    const catalog = {
      models: [model('custom-default', 'upstream-c', { isDefault: true })],
      permissions: [permission('full_access')]
    }
    const ok = await resolver({ catalogs: { rotom: catalog } }).resolveTarget(input({
      request: { providerId: 'rotom', agentProfileId: ROTOM_CUSTOM }
    }))
    expect(ok).toMatchObject({ ok: true, target: { agentProfileId: ROTOM_CUSTOM, model: { id: 'custom-default' } } })

    const missing = await resolver({ catalogs: { rotom: catalog } }).resolveTarget(input({
      request: { providerId: 'rotom', agentProfileId: 'rotom:4444444444444444' }
    }))
    expect(missing).toMatchObject({ ok: false, code: 'provider_unavailable' })
  })

  it('does not guess the first model when a cross-Profile target has no unique default', async () => {
    const { resolveTarget } = resolver({
      catalogs: {
        rotom: {
          models: [model('model-a', 'upstream-a'), model('model-b', 'upstream-b')],
          permissions: [permission('full_access')]
        }
      }
    })
    expect(await resolveTarget(input({ request: { providerId: 'rotom' } }))).toMatchObject({
      ok: false, code: 'model_selection_required', availableModels: ['model-a', 'model-b']
    })
    const sameProfile = resolver({
      parentDetail: { modelId: '', effort: 'medium' },
      catalogs: { pi: { models: [model('model-a'), model('model-b')], permissions: [permission('full_access')] } }
    })
    expect(await sameProfile.resolveTarget(input({ request: { providerId: 'pi' } }))).toMatchObject({
      ok: false, code: 'model_selection_required'
    })
  })

  it('rejects explicit or inherited model and effort selections the host catalog cannot prove', async () => {
    const empty = { models: [], permissions: [permission('full_access')] }
    const { resolveTarget } = resolver({
      parentDetail: { modelId: 'parent-model', effort: 'medium' },
      catalogs: { pi: empty, rotom: empty }
    })
    expect(await resolveTarget(input({ request: { providerId: 'rotom', model: { id: 'model-a' } } })))
      .toMatchObject({ ok: false, code: 'model_unavailable' })
    expect(await resolveTarget(input({ request: { providerId: 'rotom' } })))
      .toMatchObject({ ok: false, code: 'model_unavailable' })
    expect(await resolveTarget(input({ request: { providerId: 'pi', agentProfileId: PI_PROFILE, effort: 'high' } })))
      .toMatchObject({ ok: false, code: 'model_unavailable' })
  })

  it('validates an explicit model, upstream and effort against the host catalog', async () => {
    const catalog = {
      models: [model('model-a', 'upstream-a', { efforts: [effort('low'), effort('high')] })],
      permissions: [permission('full_access')]
    }
    const { resolveTarget } = resolver({ catalogs: { rotom: catalog } })
    expect(await resolveTarget(input({
      request: { providerId: 'rotom', model: { id: 'missing' } }
    }))).toMatchObject({ ok: false, code: 'model_unavailable', availableModels: ['model-a'] })
    expect(await resolveTarget(input({
      request: { providerId: 'rotom', model: { id: 'model-a', providerId: 'upstream-wrong' } }
    }))).toMatchObject({ ok: false, code: 'model_unavailable' })
    expect(await resolveTarget(input({
      request: { providerId: 'rotom', model: { id: 'model-a', providerId: 'upstream-a' }, effort: 'max' }
    }))).toMatchObject({ ok: false, code: 'effort_unavailable' })
    expect(await resolveTarget(input({
      request: { providerId: 'rotom', model: { id: 'model-a', providerId: 'upstream-a' }, effort: 'high' }
    }))).toMatchObject({
      ok: true,
      target: { model: { id: 'model-a', providerId: 'upstream-a' }, effort: 'high' }
    })
  })

  it('rejects escalation to a wider-only Provider and inherits a narrower supported tier otherwise', async () => {
    const rotomCatalog = {
      models: [model('rotom-default', 'upstream-r', { isDefault: true })],
      permissions: [permission('full_access')]
    }
    const denied = await resolver({ catalogs: { rotom: rotomCatalog } }).resolveTarget(input({
      callerMode: 'default', request: { providerId: 'rotom' }
    }))
    expect(denied).toMatchObject({ ok: false, code: 'permission_mode_escalation_denied', availablePermissionModes: ['full_access'] })

    const opencode = await resolver({
      catalogs: {
        opencode: {
          models: [model('opencode-model', 'upstream-o', { isDefault: true })],
          permissions: [permission('default'), permission('full_access')]
        }
      }
    }).resolveTarget(input({
      callerProvider: 'claude', callerProfile: null, callerMode: 'auto_review',
      request: { providerId: 'opencode' }
    }))
    expect(opencode).toMatchObject({ ok: true, target: { permissionMode: 'default' } })
    expect(permissionWithinCaller('full_access', ['default', 'auto_review'], { callerProvider: 'claude', targetProvider: 'claude' }))
      .toEqual({ ok: true, mode: 'auto_review' })
    expect(permissionWithinCaller('default', ['full_access'], { callerProvider: 'claude', targetProvider: 'claude' }))
      .toMatchObject({ ok: false })
    expect(supportedPermissionModes('toString')).toEqual([])
    expect(supportedPermissionModes('__proto__')).toEqual([])
    expect(permissionWithinCaller('full_access', supportedPermissionModes('constructor'), { callerProvider: 'claude', targetProvider: 'constructor' }))
      .toEqual({ ok: false, available: [], supported: [] })
  })

  it('compares permission effects across Providers instead of mapping same-named tiers by rank', async () => {
    const codexCatalog = {
      models: [model('codex-model', 'upstream-c', { isDefault: true })],
      permissions: [permission('default'), permission('auto_review'), permission('full_access')]
    }
    const opencodeCatalog = {
      models: [model('opencode-model', 'upstream-o', { isDefault: true })],
      permissions: [permission('default'), permission('full_access')]
    }
    const denied = await resolver({ catalogs: { codex: codexCatalog } }).resolveTarget(input({
      callerProvider: 'claude', callerProfile: null, callerMode: 'default',
      request: { providerId: 'codex' }
    }))
    expect(denied).toMatchObject({ ok: false, code: 'permission_mode_escalation_denied' })

    const compatible = await resolver({ catalogs: { opencode: opencodeCatalog } }).resolveTarget(input({
      callerProvider: 'claude', callerProfile: null, callerMode: 'default',
      request: { providerId: 'opencode' }
    }))
    expect(compatible).toMatchObject({ ok: true, target: { permissionMode: 'default' } })

    const contained = await resolver({ catalogs: { codex: codexCatalog } }).resolveTarget(input({
      callerProvider: 'claude', callerProfile: null, callerMode: 'auto_accept_edits',
      request: { providerId: 'codex' }
    }))
    expect(contained).toMatchObject({ ok: true, target: { permissionMode: 'default' } })

    const reviewer = await resolver({ catalogs: { codex: codexCatalog } }).resolveTarget(input({
      callerProvider: 'claude', callerProfile: null, callerMode: 'auto_review',
      request: { providerId: 'codex' }
    }))
    expect(reviewer).toMatchObject({ ok: false, code: 'permission_mode_escalation_denied' })
  })

  it('rejects unknown Providers, cross-Provider Pi without a Profile, unavailable descriptors and unauthorized directories', async () => {
    const catalog = {
      models: [model('model-a', 'upstream-a', { isDefault: true })],
      permissions: [permission('full_access')]
    }
    expect(await resolver({ catalogs: { pi: catalog, rotom: catalog } }).resolveTarget(input({
      request: { providerId: 'cursor' }
    }))).toMatchObject({ ok: false, code: 'provider_unavailable' })
    expect(await resolver({ catalogs: { pi: catalog, rotom: catalog } }).resolveTarget(input({
      callerProvider: 'codex', callerProfile: null,
      request: { providerId: 'pi' }
    }))).toMatchObject({ ok: false, code: 'provider_unavailable' })
    expect(await resolver({ catalogs: { pi: catalog, rotom: catalog } }).resolveTarget(input({
      request: { providerId: 'pi', agentProfileId: 'rotom:default' }
    }))).toMatchObject({ ok: false, code: 'provider_unavailable' })
    const disabled = await resolver({
      descriptors: [descriptor('rotom', 'pi_rpc', false)],
      catalogs: { rotom: catalog }
    }).resolveTarget(input({ request: { providerId: 'rotom' } }))
    expect(disabled).toMatchObject({ ok: false, code: 'provider_unavailable' })
    const unauthorized = await resolver({
      catalogs: { rotom: catalog },
      authorizeWorkspace: () => { throw new Error('not authorized') }
    }).resolveTarget(input({ request: { providerId: 'rotom' } }))
    expect(unauthorized).toMatchObject({ ok: false, code: 'workspace_not_authorized' })
  })

  it('accepts an authorized canonical alias while keeping the stored session cwd', async () => {
    const aliasCwd = '/tmp/scry-alias-repo'
    const canonicalCwd = '/private/tmp/scry-alias-repo'
    const base = input({ request: { providerId: 'pi', agentProfileId: PI_PROFILE } })
    const { resolveTarget, contexts } = resolver({
      authorizeWorkspace: (cwd) => {
        expect(cwd).toBe(aliasCwd)
        return canonicalCwd
      },
      catalogs: {
        pi: {
          models: [model('alias-default', undefined, { isDefault: true })],
          permissions: [permission('full_access')]
        }
      }
    })
    const result = await resolveTarget({
      ...base,
      callerSession: { ...base.callerSession, cwd: aliasCwd },
      callerRun: { ...base.callerRun, cwd: aliasCwd }
    })
    expect(result).toMatchObject({ ok: true, target: { providerId: 'pi', cwd: aliasCwd } })
    expect(contexts).toEqual([{ providerId: 'pi', cwd: aliasCwd, agentProfileId: PI_PROFILE }])
  })

  it('refreshes the profile catalog once and rechecks only the originally requested target', async () => {
    let refreshed = 0
    let available = false
    const catalog = {
      models: [model('custom-default', 'upstream-c', { isDefault: true })],
      permissions: [permission('full_access')]
    }
    const target = createDelegateTargetResolver({
      sink: () => parentSink(undefined),
      registry: () => ({
        describe: async () => [descriptor('rotom', 'pi_rpc')],
        runControls: async (context) => envelope(context.providerId, catalog)
      }),
      profiles: {
        resolve: async (providerId, id) => available && providerId === 'rotom' && id === ROTOM_CUSTOM
          ? profile(ROTOM_CUSTOM, 'rotom')
          : undefined,
        refresh: async () => { refreshed += 1; available = true }
      }
    })
    const result = await target(input({ request: { providerId: 'rotom', agentProfileId: ROTOM_CUSTOM } }))
    expect(result).toMatchObject({ ok: true, target: { agentProfileId: ROTOM_CUSTOM } })
    expect(refreshed).toBe(1)

    refreshed = 0
    available = false
    const wrong = await createDelegateTargetResolver({
      sink: () => parentSink(undefined),
      registry: () => ({
        describe: async () => [descriptor('rotom', 'pi_rpc')],
        runControls: async (context) => envelope(context.providerId, catalog)
      }),
      profiles: {
        resolve: async () => refreshed === 0 ? undefined : profile('rotom:5555555555555555', 'rotom'),
        refresh: async () => { refreshed += 1 }
      }
    })(input({ request: { providerId: 'rotom', agentProfileId: ROTOM_CUSTOM } }))
    expect(wrong).toMatchObject({ ok: false, code: 'provider_unavailable' })
    expect(refreshed).toBe(1)
  })
})
