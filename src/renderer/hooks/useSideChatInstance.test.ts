import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationPreview, ConversationSummary, ConversationTargetRequest } from '@shared/conversation-api'
import { SIDE_CHAT_DEFAULT_TITLE, type SideChatInitialTarget } from '@shared/conversation'
import type { DetectedAgent } from '../env'
import { SIDE_CHAT_COPY } from '../constants/side-chat-copy'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { useSideChatInstance } from './useSideChatInstance'
import { readSideChatPreferences, writeSideChatPreference } from '../side-chat-preferences'
import { conversationTarget, prepareConversationSend } from '../conversation-handoff'
import { parseConversationTarget, parseSend } from '../../main/conversation-request'

const hooks = vi.hoisted(() => ({ index: 0, slots: [] as unknown[] }))

vi.mock('react', () => ({
  useRef: (initial: unknown) => hooks.slots[hooks.index++] ??= { current: initial },
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) hooks.slots[slot] = typeof initial === 'function' ? initial() : initial
    return [hooks.slots[slot], (value: unknown) => {
      hooks.slots[slot] = typeof value === 'function' ? value(hooks.slots[slot]) : value
    }]
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {}
}))

const memoryStorage = () => {
  const rows = new Map<string, string>()
  return {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => { rows.set(key, value) }
  }
}

const controlledStorage = () => {
  const rows = new Map<string, string>()
  let failNext = 0
  let allowed = Number.POSITIVE_INFINITY
  return {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failNext > 0) { failNext -= 1; throw new Error('QuotaExceededError') }
      if (allowed <= 0) throw new Error('QuotaExceededError')
      allowed -= 1
      rows.set(key, value)
    },
    failNextWrites: (count: number) => { failNext = count },
    allowWrites: (count: number) => { allowed = count }
  }
}

const agent = (id: string, agentProfileId?: string): DetectedAgent => ({
  id, name: id, bin: id, path: `/bin/${id}`, ...(agentProfileId ? { agentProfileId } : {})
})

const summary = (target: SideChatInitialTarget): ConversationSummary => ({
  id: 'child-1', cwd: '/repo', title: SIDE_CHAT_DEFAULT_TITLE, turnCount: 0, revision: 1,
  sideChat: {
    source: { kind: 'conversation', conversationId: 'parent-1' },
    parentTitleAtCapture: '主会话标题',
    initialTarget: target,
    throughOrdinal: 7,
    throughRunId: 'run-7',
    capturedAt: Date.UTC(2026, 0, 2, 3, 4),
    prefixFingerprint: 'fingerprint',
    messageCount: 12
  }
})

function render(conversation: ConversationSummary, agents: DetectedAgent[]) {
  hooks.index = 0
  return useSideChatInstance({ conversation, agents })
}

function reopen(conversation: ConversationSummary, agents: DetectedAgent[]) {
  hooks.slots = []
  return render(conversation, agents)
}

function previewApi() {
  return vi.fn(async (conversationId: string, target: ConversationTargetRequest): Promise<ConversationPreview> => ({
    conversationId, revision: 4,
    target: { providerId: target.providerId, ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}), continuationKey: `${target.providerId}-continuation` },
    continuation: { kind: 'fresh', missingItems: [] }, missingItems: []
  }))
}

let storage: ReturnType<typeof memoryStorage>

beforeEach(() => {
  hooks.index = 0
  hooks.slots = []
  storage = memoryStorage()
  vi.stubGlobal('window', { localStorage: storage, scry: {} })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useSideChatInstance asynchronous Rotom identity resolution', () => {
  it('resolves a rotom:default target to the bare rotom launcher after inventory loads', () => {
    const child = summary({ providerId: 'rotom', agentProfileId: 'rotom:default' })
    const reading = render(child, [])
    expect(reading.chatProps.selectedAgentId).toBe('rotom:default')
    expect(reading.blockedReason).toBe(SIDE_CHAT_COPY.providerReading)

    const loaded = render(child, [agent('rotom', 'rotom:default')])
    expect(loaded.chatProps.selectedAgentId).toBe('rotom')
    expect(loaded.blockedReason).toBeUndefined()
    expect(loaded.chatProps.sendBlockedReason).toBeUndefined()
  })

  it('resolves a saved bare rotom choice to a rotom:default inventory launcher', () => {
    writeSideChatPreference('child-1', { agentId: 'rotom', permissionMode: 'default' }, storage)
    const child = summary({ providerId: 'codex' })
    const reading = render(child, [])
    expect(reading.chatProps.selectedAgentId).toBe('rotom')
    expect(reading.blockedReason).toBe(SIDE_CHAT_COPY.providerReading)

    const loaded = render(child, [agent('rotom:default')])
    expect(loaded.chatProps.selectedAgentId).toBe('rotom:default')
    expect(loaded.blockedReason).toBeUndefined()
    expect(readSideChatPreferences(storage).get('child-1')?.agentId).toBe('rotom')
  })

  it('keeps an explicit user selection when the inventory changes', () => {
    const child = summary({ providerId: 'rotom', agentProfileId: 'rotom:default' })
    const initial = render(child, [agent('claude')])
    expect(initial.blockedReason).toBe(SIDE_CHAT_COPY.providerUnavailable('rotom:default'))

    initial.chatProps.onSelectAgent('claude')
    const switched = render(child, [agent('claude'), agent('rotom', 'rotom:default')])
    expect(switched.chatProps.selectedAgentId).toBe('claude')
    expect(switched.blockedReason).toBeUndefined()
    expect(readSideChatPreferences(storage).get('child-1')?.agentId).toBe('claude')
  })

  it('blocks a restored historical model beyond routing bounds and lets the user correct it', () => {
    const longModel = 'm'.repeat(129)
    writeSideChatPreference('child-1', { agentId: 'opencode', model: { id: longModel }, permissionMode: 'default' }, storage)
    const child = summary({ providerId: 'codex' })
    const blocked = render(child, [agent('opencode')])
    expect(blocked.chatProps.runControls.model).toEqual({ id: longModel })
    expect(blocked.blockedReason).toBe('当前 Provider 不支持所选模型、推理强度或权限，请重新选择')

    blocked.chatProps.onRunModel({ id: 'valid-model' })
    const corrected = render(child, [agent('opencode')])
    expect(corrected.blockedReason).toBeUndefined()
    expect(corrected.chatProps.runControls.model).toEqual({ id: 'valid-model' })
  })

  it('keeps a persisted historical side-chat target readable and lets the user reselect model and effort', () => {
    const model = { id: 'm'.repeat(240), providerId: 'u'.repeat(240) }
    const effort = 'e'.repeat(240)
    const blocked = render(summary({ providerId: 'opencode', model, effort }), [agent('opencode')])
    expect(blocked.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
    expect(blocked.blockedReason).toBe('当前 Provider 不支持所选模型、推理强度或权限，请重新选择')

    blocked.chatProps.onRunModel({ id: 'm'.repeat(128), providerId: 'u'.repeat(128) })
    const afterModel = render(summary({ providerId: 'opencode', model, effort }), [agent('opencode')])
    expect(afterModel.blockedReason).toBe(blocked.blockedReason)
    afterModel.chatProps.onRunEffort('e'.repeat(64))
    const corrected = render(summary({ providerId: 'opencode', model, effort }), [agent('opencode')])
    expect(corrected.blockedReason).toBeUndefined()
    expect(corrected.chatProps.runControls).toEqual({
      model: { id: 'm'.repeat(128), providerId: 'u'.repeat(128) }, effort: 'e'.repeat(64), permissionMode: 'default'
    })
  })

  it('prepares corrected and cleared sends from a legacy over-limit target, while the stale target stays refused', async () => {
    const model = { id: 'm'.repeat(240), providerId: 'u'.repeat(240) }
    const effort = 'e'.repeat(240)
    const conversation = summary({ providerId: 'opencode', model, effort })
    const agents = [agent('opencode')]
    const blocked = render(conversation, agents)
    expect(blocked.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
    expect(blocked.blockedReason).toBe('当前 Provider 不支持所选模型、推理强度或权限，请重新选择')
    const staleTarget = conversationTarget(blocked.chatProps.selectedAgentId, blocked.chatProps.runControls, agents)
    expect(() => parseConversationTarget(staleTarget)).toThrow('统一对话模型或 effort 参数无效')

    const boundedModel = { id: 'm'.repeat(128), providerId: 'u'.repeat(128) }
    const boundedEffort = 'e'.repeat(64)
    blocked.chatProps.onRunModel(boundedModel)
    const afterModelChoice = render(conversation, agents)
    expect(afterModelChoice.blockedReason).toBe(blocked.blockedReason)
    afterModelChoice.chatProps.onRunEffort(boundedEffort)
    const corrected = render(conversation, agents)
    expect(corrected.blockedReason).toBeUndefined()
    const correctedPreview = previewApi()
    const correctedTarget = conversationTarget(corrected.chatProps.selectedAgentId, corrected.chatProps.runControls, agents)
    const correctedRequest = await prepareConversationSend(
      { preview: correctedPreview }, conversation.id, correctedTarget, '修正后重发', 'command-12345678')
    expect(correctedPreview).toHaveBeenCalledWith(conversation.id, correctedTarget)
    expect(correctedRequest).toMatchObject({
      providerId: 'opencode', model: boundedModel, effort: boundedEffort, permissionMode: 'default',
      conversationId: conversation.id, prompt: '修正后重发'
    })
    expect(parseSend(correctedRequest)).toMatchObject(correctedRequest)

    corrected.chatProps.onRunModel(undefined)
    const afterModel = render(conversation, agents)
    expect(afterModel.chatProps.runControls).toEqual({ effort: boundedEffort, permissionMode: 'default' })
    afterModel.chatProps.onRunEffort(undefined)
    const cleared = render(conversation, agents)
    expect(cleared.blockedReason).toBeUndefined()
    const clearedPreview = previewApi()
    const clearedTarget = conversationTarget(cleared.chatProps.selectedAgentId, cleared.chatProps.runControls, agents)
    const clearedRequest = await prepareConversationSend(
      { preview: clearedPreview }, conversation.id, clearedTarget, '清除后重发', 'command-12345679')
    expect(clearedPreview).toHaveBeenCalledWith(conversation.id, clearedTarget)
    expect(clearedRequest).toMatchObject({
      providerId: 'opencode', permissionMode: 'default', conversationId: conversation.id, prompt: '清除后重发'
    })
    expect(clearedRequest.model).toBeUndefined()
    expect(clearedRequest.effort).toBeUndefined()
    const parsedCleared = parseSend(clearedRequest)
    expect(parsedCleared).toMatchObject(clearedRequest)
    expect(parsedCleared.model).toBeUndefined()
    expect(parsedCleared.effort).toBeUndefined()
  })

  it('keeps the frozen model and effort for a legacy agent-only preference on the same agent', () => {
    const model = { id: 'legacy-model', providerId: 'openai' }
    const effort = 'high'
    writeSideChatPreference('child-1', { agentId: 'opencode', permissionMode: 'default' }, storage)
    const reopened = reopen(summary({ providerId: 'opencode', model, effort }), [agent('opencode')])
    expect(reopened.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
  })

  it('does not carry a frozen target model to a different agent from a legacy preference', () => {
    writeSideChatPreference('child-1', { agentId: 'claude', permissionMode: 'default' }, storage)
    const reopened = reopen(summary({ providerId: 'opencode', model: { id: 'legacy-model' }, effort: 'high' }),
      [agent('claude'), agent('opencode')])
    expect(reopened.chatProps.selectedAgentId).toBe('claude')
    expect(reopened.chatProps.runControls).toEqual({ permissionMode: 'default' })
  })

  it('keeps explicit clears after reopening instead of restoring the frozen target', () => {
    const model = { id: 'legacy-model', providerId: 'openai' }
    const effort = 'high'
    const conversation = summary({ providerId: 'opencode', model, effort })
    const agents = [agent('opencode')]
    const seeded = reopen(conversation, agents)
    expect(seeded.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
    seeded.chatProps.onRunModel(undefined)
    const afterModel = render(conversation, agents)
    afterModel.chatProps.onRunEffort(undefined)
    const cleared = render(conversation, agents)
    expect(cleared.chatProps.runControls).toEqual({ permissionMode: 'default' })
    const reopened = reopen(conversation, agents)
    expect(reopened.chatProps.runControls).toEqual({ permissionMode: 'default' })
  })

  it('retries a refused catalog without blocking the open picker behind a loading state', async () => {
    const catalog = {
      models: [{ model: { id: 'available' }, label: 'Available', efforts: [] }],
      permissions: [{ id: 'default', label: 'Default', description: '' }]
    }
    let calls = 0
    vi.stubGlobal('window', { localStorage: storage, scry: {
      runControls: vi.fn(async () => {
        calls += 1
        return calls === 1
          ? { providerId: 'opencode', mode: 'read', state: 'unsupported', data: null, reason: '模型目录读取失败' }
          : { providerId: 'opencode', mode: 'read', state: 'ready', data: catalog }
      })
    } })
    const conversation = summary({ providerId: 'opencode', model: { id: 'saved-model' } })
    const agents = [agent('opencode')]
    const opened = reopen(conversation, agents)
    opened.chatProps.onOpenRunControls?.('modelEffort')
    await vi.waitFor(() => {
      expect(render(conversation, agents).chatProps.runControlsReason).toBe('模型目录读取失败')
    })
    const failed = render(conversation, agents)
    expect(failed.chatProps.runControlsLoading).toBe(false)
    failed.chatProps.onOpenRunControls?.('modelEffort')
    const retrying = render(conversation, agents)
    expect(retrying.chatProps.runControlsLoading).toBe(false)
    expect(retrying.chatProps.runControlsReason).toBe('模型目录读取失败')
    await vi.waitFor(() => {
      expect(render(conversation, agents).chatProps.runControlCatalog.models).toHaveLength(1)
    })
  })

  it('does not revive a frozen model or effort after the user explicitly cleared them', () => {
    const model = { id: 'm'.repeat(240), providerId: 'u'.repeat(240) }
    const effort = 'e'.repeat(240)
    const conversation = summary({ providerId: 'opencode', model, effort })
    writeSideChatPreference('child-1', { agentId: 'opencode', model: { id: 'picked-model' }, permissionMode: 'default' }, storage)
    const reopened = render(conversation, [agent('opencode')])
    expect(reopened.chatProps.runControls).toEqual({ model: { id: 'picked-model' }, permissionMode: 'default' })

    reopened.chatProps.onRunModel(undefined)
    const afterClear = render(conversation, [agent('opencode')])
    expect(afterClear.chatProps.runControls).toEqual({ permissionMode: 'default' })
  })

  it('keeps a partial clear across reopening without restoring the cleared model', () => {
    const model = { id: 'frozen-model', providerId: 'openai' }
    const effort = 'high'
    const conversation = summary({ providerId: 'opencode', model, effort })
    const agents = [agent('opencode')]
    const opened = reopen(conversation, agents)
    opened.chatProps.onRunModel(undefined)
    const reopened = reopen(conversation, agents)
    expect(reopened.chatProps.runControls).toEqual({ effort, permissionMode: 'default' })
  })

  it('does not revive a frozen over-limit target when saving the clear runs out of quota', () => {
    const model = { id: 'm'.repeat(240), providerId: 'u'.repeat(240) }
    const effort = 'e'.repeat(240)
    const conversation = summary({ providerId: 'opencode', model, effort })
    const agents = [agent('opencode')]
    const limited = controlledStorage()
    writeSideChatPreference('child-1', { agentId: 'opencode', model: { id: 'picked-model' }, permissionMode: 'default' }, limited)
    vi.stubGlobal('window', { localStorage: limited, scry: {} })
    const opened = reopen(conversation, agents)
    expect(opened.chatProps.runControls).toEqual({ model: { id: 'picked-model' }, permissionMode: 'default' })
    limited.allowWrites(1)
    opened.chatProps.onRunModel(undefined)
    const reopened = reopen(conversation, agents)
    expect(reopened.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(reopened.blockedReason).toBeUndefined()
  })

  it('does not persist a partial clear when the preference write fails first', () => {
    const model = { id: 'legacy-model', providerId: 'openai' }
    const conversation = summary({ providerId: 'opencode', model })
    const agents = [agent('opencode')]
    const limited = controlledStorage()
    writeSideChatPreference('child-1', { agentId: 'opencode', permissionMode: 'default' }, limited)
    vi.stubGlobal('window', { localStorage: limited, scry: {} })
    const opened = reopen(conversation, agents)
    expect(opened.chatProps.runControls).toEqual({ model, permissionMode: 'default' })
    limited.failNextWrites(1)
    opened.chatProps.onRunModel(undefined)
    const reopened = reopen(conversation, agents)
    expect(reopened.chatProps.runControls).toEqual({ model, permissionMode: 'default' })
  })

  it('does not substitute another Rotom profile for a non-default target', () => {
    const child = summary({ providerId: 'rotom', agentProfileId: 'rotom:other' })
    const loaded = render(child, [agent('rotom', 'rotom:default')])
    expect(loaded.chatProps.selectedAgentId).toBe('rotom:other')
    expect(loaded.blockedReason).toBe(SIDE_CHAT_COPY.providerUnavailable('rotom:other'))
  })
})

describe('useSideChatInstance legacy target seeding across Pi and Rotom profiles', () => {
  const PI_PROFILE = 'pi:0123456789abcdef'
  const OTHER_PI_PROFILE = 'pi:fedcba9876543210'
  const model = { id: 'pi-model', providerId: 'pi-upstream' }
  const effort = 'high'
  const piInventory = (profile: string) => [agent('pi:default', profile), agent(profile, profile)]

  it('preserves a frozen model and effort after changing only the permission mode', () => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    const agents = piInventory(PI_PROFILE)
    render(conversation, agents).chatProps.onPermissionMode('full_access')
    expect(reopen(conversation, agents).chatProps.runControls).toEqual({ model, effort, permissionMode: 'full_access' })
  })

  it('drops a refusal when the selected Pi alias resolves to another registered profile', async () => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    writeSideChatPreference('child-1', { agentId: 'pi:default', permissionMode: 'default' }, storage)
    const runControls = vi.fn(async ({ agentProfileId }: { agentProfileId: string }) => agentProfileId === PI_PROFILE
      ? { providerId: 'pi', state: 'unsupported', data: null, reason: '旧目录读取失败' }
      : { providerId: 'pi', state: 'ready', data: { models: [{ label: 'new model' }], permissions: [] } })
    vi.stubGlobal('window', { localStorage: storage, scry: { runControls } })
    render(conversation, piInventory(PI_PROFILE)).chatProps.onOpenRunControls?.('modelEffort')
    await vi.waitFor(() => expect(render(conversation, piInventory(PI_PROFILE)).chatProps.runControlsReason).toBe('旧目录读取失败'))
    const changed = render(conversation, piInventory(OTHER_PI_PROFILE)).chatProps
    expect(changed.runControlsReason).toBe(SIDE_CHAT_COPY.catalogNotRead)
    expect(runControls).toHaveBeenCalledTimes(1)
    changed.onOpenRunControls?.('modelEffort')
    expect(render(conversation, piInventory(OTHER_PI_PROFILE)).chatProps.runControlsLoading).toBe(true)
    await vi.waitFor(() => expect(render(conversation, piInventory(OTHER_PI_PROFILE)).chatProps.runControlCatalog.models)
      .toEqual([{ label: 'new model' }]))
    expect(render(conversation, piInventory(PI_PROFILE)).chatProps.runControlCatalog.models).toEqual([])
  })

  it.each(['pi:default', 'pi'])('keeps the frozen target for a %s inventory alias of the same Pi profile', async (alias) => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    const agents = [agent(alias, PI_PROFILE), agent(PI_PROFILE, PI_PROFILE)]
    writeSideChatPreference('child-1', { agentId: alias, permissionMode: 'default' }, storage)
    const reopened = reopen(conversation, agents)
    expect(reopened.chatProps.selectedAgentId).toBe(alias)
    expect(reopened.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
    expect(reopened.blockedReason).toBeUndefined()
    const target = conversationTarget(reopened.chatProps.selectedAgentId, reopened.chatProps.runControls, agents)
    expect(target).toEqual({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort, permissionMode: 'default' })
    const preview = previewApi()
    const request = await prepareConversationSend({ preview }, conversation.id, target, '继续', 'command-pi-1234')
    expect(preview).toHaveBeenCalledWith(conversation.id, target)
    expect(parseSend(request)).toMatchObject(request)

    reopened.chatProps.onRunModel(undefined)
    const afterModel = render(conversation, agents)
    afterModel.chatProps.onRunEffort(undefined)
    const cleared = render(conversation, agents)
    expect(cleared.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(reopen(conversation, agents).chatProps.runControls).toEqual({ permissionMode: 'default' })
  })

  it('defers a same-profile Pi alias seed until the inventory loads', () => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    const agents = piInventory(PI_PROFILE)
    writeSideChatPreference('child-1', { agentId: 'pi:default', permissionMode: 'default' }, storage)
    const reading = render(conversation, [])
    expect(reading.chatProps.selectedAgentId).toBe('pi:default')
    expect(reading.blockedReason).toBe(SIDE_CHAT_COPY.providerReading)
    const loaded = render(conversation, agents)
    expect(loaded.chatProps.selectedAgentId).toBe('pi:default')
    expect(loaded.blockedReason).toBeUndefined()
    expect(loaded.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
  })

  it('does not carry a legacy Pi target to another launcher or removed profile', () => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    const multi = [agent('pi:default', OTHER_PI_PROFILE), agent(PI_PROFILE, PI_PROFILE), agent(OTHER_PI_PROFILE, OTHER_PI_PROFILE)]
    writeSideChatPreference('child-1', { agentId: 'pi:default', permissionMode: 'default' }, storage)
    const other = reopen(conversation, multi)
    expect(other.chatProps.selectedAgentId).toBe('pi:default')
    expect(other.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(conversationTarget(other.chatProps.selectedAgentId, other.chatProps.runControls, multi))
      .toEqual({ providerId: 'pi', agentProfileId: OTHER_PI_PROFILE, permissionMode: 'default' })

    const removed = reopen(conversation, [agent('pi:default')])
    expect(removed.chatProps.selectedAgentId).toBe('pi:default')
    expect(removed.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(removed.blockedReason).toBe(CONVERSATION_COPY.piProfileNotRegistered('pi:default'))
  })

  it('does not treat a bare pi preference as the frozen profile from the provider string alone', () => {
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model, effort })
    writeSideChatPreference('child-1', { agentId: 'pi', permissionMode: 'default' }, storage)
    const reopened = reopen(conversation, piInventory(PI_PROFILE))
    expect(reopened.chatProps.selectedAgentId).toBe('pi')
    expect(reopened.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(reopened.blockedReason).toBe(CONVERSATION_COPY.piProfileNotRegistered('pi'))
  })

  it('keeps a frozen Rotom default alias but not a non-default profile from a legacy preference', () => {
    const agents = [agent('rotom', 'rotom:default'), agent('rotom:other', 'rotom:other')]
    writeSideChatPreference('child-1', { agentId: 'rotom', permissionMode: 'default' }, storage)
    const kept = reopen(summary({ providerId: 'rotom', agentProfileId: 'rotom:default', model, effort }), agents)
    expect(kept.chatProps.runControls).toEqual({ model, effort, permissionMode: 'default' })
    const other = reopen(summary({ providerId: 'rotom', agentProfileId: 'rotom:other', model, effort }), agents)
    expect(other.chatProps.selectedAgentId).toBe('rotom')
    expect(other.chatProps.runControls).toEqual({ permissionMode: 'default' })
  })

  it('keeps a legacy over-limit Pi alias target blocked until the user clears it', () => {
    const overModel = { id: 'm'.repeat(240), providerId: 'u'.repeat(240) }
    const overEffort = 'e'.repeat(240)
    const conversation = summary({ providerId: 'pi', agentProfileId: PI_PROFILE, model: overModel, effort: overEffort })
    const agents = piInventory(PI_PROFILE)
    writeSideChatPreference('child-1', { agentId: 'pi:default', permissionMode: 'default' }, storage)
    const blocked = reopen(conversation, agents)
    expect(blocked.chatProps.runControls).toEqual({ model: overModel, effort: overEffort, permissionMode: 'default' })
    expect(blocked.blockedReason).toBe('当前 Provider 不支持所选模型、推理强度或权限，请重新选择')
    blocked.chatProps.onRunModel(undefined)
    const afterModel = render(conversation, agents)
    afterModel.chatProps.onRunEffort(undefined)
    const cleared = render(conversation, agents)
    expect(cleared.chatProps.runControls).toEqual({ permissionMode: 'default' })
    expect(cleared.blockedReason).toBeUndefined()
  })
})
