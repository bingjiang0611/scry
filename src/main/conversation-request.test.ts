import { describe, expect, it } from 'vitest'
import { parseConversationTarget, parseSend, parseSideChatCreate, parseSideChatPreviewOptions } from './conversation-request'

describe('conversation target allowlist', () => {
  it.each(['claude', 'codex', 'qoder', 'opencode'] as const)('accepts %s on its default configuration', (providerId) => {
    expect(parseConversationTarget({ providerId })).toEqual({ providerId })
  })

  it('keeps the Qoder/OpenCode control fields it supports', () => {
    expect(parseConversationTarget({
      providerId: 'opencode',
      model: { id: 'claude-sonnet-4', providerId: 'anthropic' },
      effort: 'high',
      permissionMode: 'full_access'
    })).toEqual({
      providerId: 'opencode',
      model: { id: 'claude-sonnet-4', providerId: 'anthropic' },
      effort: 'high',
      permissionMode: 'full_access'
    })
  })

  it.each(['qoder', 'opencode', 'claude', 'codex'] as const)('rejects a named profile for %s', (providerId) => {
    expect(() => parseConversationTarget({ providerId, agentProfileId: 'pi:0123456789abcdef' }))
      .toThrow('统一对话仅支持 Pi 命名 Profile')
  })

  it('still requires a registered profile for Pi and rejects unknown providers', () => {
    expect(() => parseConversationTarget({ providerId: 'pi' })).toThrow('统一对话 Pi 必须选择已登记的 Agent Profile')
    expect(() => parseConversationTarget({ providerId: 'cursor' })).toThrow('统一对话 Provider 不受支持')
  })

  it('accepts Rotom with a default or custom registered Profile', () => {
    expect(parseConversationTarget({ providerId: 'rotom', agentProfileId: 'rotom:default' })).toEqual({
      providerId: 'rotom', agentProfileId: 'rotom:default'
    })
    expect(parseConversationTarget({ providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' })).toEqual({
      providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef'
    })
    expect(() => parseConversationTarget({ providerId: 'rotom' })).toThrow('统一对话 Rotom 必须选择已登记的 Agent Profile')
    expect(() => parseConversationTarget({ providerId: 'rotom', agentProfileId: 'pi:0123456789abcdef' }))
      .toThrow('统一对话 Rotom 必须选择已登记的 Agent Profile')
    expect(() => parseConversationTarget({ providerId: 'pi', agentProfileId: 'rotom:default' }))
      .toThrow('统一对话 Pi 必须选择已登记的 Agent Profile')
  })

  it('bounds model, upstream provider and effort to the routing limits at target and send validation', () => {
    const atLimit = {
      providerId: 'opencode' as const,
      model: { id: 'm'.repeat(128), providerId: 'u'.repeat(128) },
      effort: 'e'.repeat(64)
    }
    expect(parseConversationTarget(atLimit)).toEqual(atLimit)
    expect(parseConversationTarget({
      ...atLimit,
      model: { id: ` ${'m'.repeat(128)} `, providerId: ` ${'u'.repeat(128)} ` },
      effort: ` ${'e'.repeat(64)} `
    })).toEqual(atLimit)
    const sendBase = {
      ...atLimit, conversationId: 'conversation-1', expectedRevision: 0,
      expectedContinuationKey: 'continuation-1', commandId: 'command-1', prompt: 'hello', selectedItems: []
    }
    expect(parseSend(sendBase)).toMatchObject(atLimit)

    const overlay = [
      { model: { ...atLimit.model, id: 'm'.repeat(129) } },
      { model: { ...atLimit.model, id: 'm'.repeat(240) } },
      { model: { ...atLimit.model, providerId: 'u'.repeat(129) } },
      { effort: 'e'.repeat(65) }
    ]
    for (const change of overlay) {
      expect(() => parseConversationTarget({ ...atLimit, ...change })).toThrow('统一对话模型或 effort 参数无效')
      expect(() => parseSend({ ...sendBase, ...change })).toThrow('统一对话模型或 effort 参数无效')
    }
    for (const invalid of [
      { model: { id: '' } },
      { model: { id: '   ' } },
      { model: { id: 'model-1', providerId: '' } },
      { model: { id: 'model-1', providerId: '   ' } },
      { model: { id: 42 } },
      { effort: '' },
      { effort: '   ' },
      { effort: 42 }
    ]) {
      expect(() => parseConversationTarget({ providerId: 'opencode', ...invalid })).toThrow()
      expect(() => parseSend({ ...sendBase, ...invalid })).toThrow()
    }
  })

  it('bounds side-chat initial target model and effort to the same routing limits', () => {
    const atLimit = {
      providerId: 'opencode' as const,
      model: { id: 'm'.repeat(128), providerId: 'u'.repeat(128) },
      effort: 'e'.repeat(64)
    }
    expect(parseSideChatPreviewOptions({ initialTarget: atLimit }).initialTarget).toEqual(atLimit)
    const create = {
      source: { kind: 'conversation' as const, conversationId: '11111111-1111-4111-8111-111111111111' },
      expectedThroughOrdinal: 1, expectedThroughRunId: 'run-1',
      expectedPrefixFingerprint: 'a'.repeat(64), expectedManifestFingerprint: 'b'.repeat(64),
      commandId: 'command-12345678', initialTarget: atLimit
    }
    expect(parseSideChatCreate(create).initialTarget).toEqual(atLimit)
    for (const change of [
      { model: { ...atLimit.model, id: 'm'.repeat(129) } },
      { model: { ...atLimit.model, id: 'm'.repeat(240) } },
      { model: { ...atLimit.model, providerId: 'u'.repeat(129) } },
      { model: { ...atLimit.model, providerId: 'u'.repeat(240) } },
      { effort: 'e'.repeat(65) },
      { effort: 'e'.repeat(240) }
    ]) {
      const initialTarget = { ...atLimit, ...change }
      expect(() => parseSideChatPreviewOptions({ initialTarget })).toThrow()
      expect(() => parseSideChatCreate({ ...create, initialTarget })).toThrow()
    }
  })

  it('only echoes the canonical transport for the selected Provider and rejects arbitrary runtimeProvider strings', () => {
    expect(parseConversationTarget({ providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc' }))
      .toEqual({ providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc' })
    expect(parseConversationTarget({ providerId: 'claude', runtimeProvider: 'claude_sdk' }))
      .toEqual({ providerId: 'claude', runtimeProvider: 'claude_sdk' })
    expect(() => parseConversationTarget({ providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'claude_sdk' }))
      .toThrow('统一对话运行通道无效')
    expect(() => parseConversationTarget({ providerId: 'opencode', runtimeProvider: 'pi_rpc' }))
      .toThrow('统一对话运行通道无效')
    expect(() => parseConversationTarget({ providerId: 'claude', runtimeProvider: 'anything' }))
      .toThrow('统一对话运行通道无效')
  })
})
