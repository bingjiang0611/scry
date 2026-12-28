import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as agentDiscovery from './claude-locate'
import { createPiProfileRuntime } from './bootstrap/pi-profiles'
import { providerDetectionChannelHandlers } from './bootstrap/startup-channels'
import { piProfileForExecutable } from './pi-agent-profiles'
import { piNativeSessionDirectory, verifyPiNativeSessionIdentity } from './pi-native-history'
import { ProviderCompatibilityStore } from './provider-compatibility-manifest'
import { createRotomAdapter } from './providers/pi'
import { withRotomFixture } from './providers/pi-test-fixture'
import { ProviderRegistry } from './providers/registry'
import { providerDiscoveryFixture } from './remote/provider-discovery.fixture'
import { ConversationService, type ManagedConversationStart } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { resolveLegacyRotomBinding } from './legacy-rotom-binding'
import { upsertTraceArchiveTurn } from './transcript-archive'
import type { ConversationItemRef, ConversationTarget } from '../shared/conversation'

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const oldKey = `pi:${'a'.repeat(64)}`
const newKey = `rotom:${'b'.repeat(64)}`
const nativeSessionId = '11111111-1111-4111-8111-111111111111'
const oldTarget: ConversationTarget = { providerId: 'pi', agentProfileId: 'pi:rotom', continuationKey: oldKey }
const newTarget: ConversationTarget = { providerId: 'rotom', agentProfileId: 'rotom:default', continuationKey: newKey }

async function setup(seed = oldTarget) {
  const root = await mkdtemp(join(tmpdir(), 'scry-legacy-rotom-conversation-'))
  roots.push(root)
  await mkdir(join(root, 'project'))
  const cwd = await realpath(join(root, 'project'))
  const userData = join(root, 'userData')
  const store = new ConversationStore(userData)
  const items: ConversationItemRef[] = [
    { runId: 'old-run', itemId: 'user', contentHash: hash('旧问题') },
    { runId: 'old-run', itemId: 'assistant', contentHash: hash('旧回答') }
  ]
  expect(upsertTraceArchiveTurn({
    userDataDir: userData, cwd, sessionId: nativeSessionId, providerId: 'pi',
    turn: {
      runId: 'old-run', userText: '旧问题', done: true, status: 'completed', ts: Date.now(),
      items: [{ id: 'old-answer', runId: 'old-run', ts: new Date().toISOString(), kind: 'model', stage: 'text', text: '旧回答' }]
    }
  })).toBe(true)
  const conversation = await store.create(cwd, {
    target: seed, nativeSessionId,
    turns: [{ runId: 'old-run', items, nativeItems: items, archive: { sessionId: nativeSessionId } }]
  })
  const cursorCalls: Array<{ providerId: string; agentProfileId?: string; nativeSessionId?: string }> = []
  const started: ManagedConversationStart[] = []
  const service = new ConversationService({
    store,
    resolveContinuationKey: async ({ providerId, agentProfileId }) => (
      providerId === 'rotom' && agentProfileId === 'rotom:default' ? newKey : oldKey
    ),
    supportsHistoricalInput: () => true,
    supportsHistoryReader: () => false,
    handoffCursor: async (input) => {
      cursorCalls.push(input)
      return input.providerId === 'pi' && input.agentProfileId === 'pi:rotom' ? 1 : null
    },
    legacyRotomBinding: (input) => resolveLegacyRotomBinding(input, {
      resolveLegacyRotomProfile: async (id) => id === 'pi:rotom' ? { id: 'rotom:default' }
        : id === 'pi:0123456789abcdef' ? { id: 'rotom:0123456789abcdef' } : undefined,
      verifyNativeSession: async () => true,
      unsettledRuns: () => []
    }),
    startAppRun: async (_request, { managedConversation }) => {
      started.push(managedConversation)
      managedConversation.onProviderDispatchAttempt?.()
      return { runId: managedConversation.runId }
    }
  })
  return { store, service, conversation, cursorCalls, started }
}

describe('legacy Rotom continuation in a managed conversation', () => {
  it('discovers a custom Rotom from only the old Pi index and resumes through the verified profile and native file', async () => {
    await withRotomFixture(async (successor, root) => {
      const legacy = piProfileForExecutable(successor.executable)
      const { store, conversation, started } = await setup({ ...oldTarget, agentProfileId: legacy.id })
      const runtime = createPiProfileRuntime({ userDataDir: store.userData })
      runtime.piProfileStore().add(legacy)
      await writeFile(successor.executable, '#!/bin/sh\n[ "$1" = --version ] || exit 1\necho 0.6.0\n')
      const sessions = join(root, '.pi', 'agent', 'sessions')
      const directory = piNativeSessionDirectory(sessions, conversation.cwd)
      await mkdir(directory, { recursive: true })
      await writeFile(join(root, '.pi', 'agent', 'auth.json'), '{}')
      const bundled = join(root, 'runtime', 'pi', 'node_modules', '@earendil-works', 'pi-coding-agent')
      await mkdir(bundled, { recursive: true })
      await writeFile(join(bundled, 'package.json'), JSON.stringify({
        name: '@earendil-works/pi-coding-agent', version: '1.10.0', bin: { pi: 'cli.js' }
      }))
      await writeFile(join(bundled, 'cli.js'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([])
      const adapter = createRotomAdapter({ listProfiles: runtime.listRotomProfiles, resolveProfile: runtime.resolveRotomProfile })
      const registry = new ProviderRegistry([adapter])
      const target = { providerId: 'rotom' as const, agentProfileId: successor.id, permissionMode: 'full_access' as const }
      const service = new ConversationService({
        store,
        resolveContinuationKey: (context) => registry.continuationKey(context),
        supportsHistoricalInput: () => true,
        supportsHistoryReader: () => false,
        handoffCursor: async (input) => input.agentProfileId === legacy.id ? 1 : null,
        legacyRotomBinding: (input) => resolveLegacyRotomBinding(input, {
          resolveLegacyRotomProfile: runtime.resolveLegacyRotomProfile,
          verifyNativeSession: ({ cwd, nativeSessionId: sessionId, legacyRotom }) =>
            verifyPiNativeSessionIdentity({ sessionRoot: sessions, cwd, sessionId, legacyRotom }),
          unsettledRuns: () => []
        }),
        startAppRun: async (_request, { managedConversation }) => {
          started.push(managedConversation)
          managedConversation.onProviderDispatchAttempt?.()
          return { runId: managedConversation.runId }
        }
      })
      try {
        const desktop = providerDetectionChannelHandlers({
          smokeProviderEnabled: false, smokeDetectedAgents: [], providerRegistry: registry,
          providerCompatibility: new ProviderCompatibilityStore({ scryVersion: '1.0.0' }),
          detectInstalledAgents: async () => [],
          storedAgentProfiles: runtime.storedAgentProfiles
        })
        const agent = { id: successor.id, agentProfileId: successor.id, path: successor.executable }
        expect(await desktop['agent:detectFast']()).toMatchObject([agent])
        expect(await desktop['agent:detect']()).toMatchObject([{ ...agent, version: '0.6.0' }])
        const { discovery: remote } = providerDiscoveryFixture({
          descriptors: () => registry.describe(),
          rotomProfiles: runtime.listRotomProfiles, resolveRotomProfile: runtime.resolveRotomProfile
        })
        await remote.refreshMetadata()
        expect(remote.metadata()).toMatchObject([{ id: 'rotom', agentProfileId: successor.id }])
        const selected = { detail: 'selected' as const, providerId: 'rotom' as const, agentProfileId: successor.id }
        await expect(remote.selected({ ...selected, cwd: '/outside' })).rejects.toThrow('workspace_not_authorized')
        await expect(remote.selected({ ...selected, cwd: '/workspace' })).resolves.toMatchObject({
          id: 'rotom', agentProfileId: successor.id, available: true
        })
        const disabled = new ProviderRegistry([adapter], { disabledProviders: new Set(['rotom']) })
        await expect(disabled.continuationKey({ ...target, cwd: conversation.cwd })).rejects.toThrow('SCRY_DISABLED_PROVIDERS')
        await expect(service.preview(conversation.id, target)).rejects.toThrow('原生会话缺失或身份不匹配')
        await writeFile(join(directory, `rotom_${nativeSessionId}.jsonl`), JSON.stringify({
          type: 'session', version: 3, id: nativeSessionId, cwd: conversation.cwd
        }) + '\n')
        const preview = await service.preview(conversation.id, target)
        expect(preview.continuation).toMatchObject({ kind: 'resume', nativeSessionId, missingItems: [] })
        expect(preview.target.continuationKey).toMatch(/^rotom:[a-f0-9]{64}$/)
        const result = await service.send({
          ...target, conversationId: conversation.id, commandId: 'resume-custom', prompt: '继续', selectedItems: [],
          expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey
        })
        expect(result.status).toBe('accepted')
        expect(started).toMatchObject([{ resumeSessionId: nativeSessionId, legacyRotomFrom: legacy.id, target: preview.target }])
        const reopened = await new ConversationStore(store.userData).read(conversation.id)
        expect(reopened?.bindings).toMatchObject([
          { agentProfileId: legacy.id, retiredReason: expect.stringContaining('Rotom') },
          { providerId: 'rotom', agentProfileId: successor.id, migratedFrom: conversation.bindings[0].id, nativeSessionId }
        ])
        expect(runtime.piProfileStore().load()).toEqual([legacy])
      } finally {
        discovery.mockRestore()
        await adapter.dispose?.()
      }
    })
  })

  it('previews through the legacy binding and migrates the writer to the Rotom identity without re-handoff', async () => {
    const { store, service, conversation, cursorCalls, started } = await setup()
    const legacyBinding = conversation.bindings[0]!
    const preview = await service.preview(conversation.id, {
      providerId: 'rotom', agentProfileId: 'rotom:default'
    })
    expect(preview.target).toMatchObject(newTarget)
    expect(preview.continuation).toMatchObject({
      kind: 'resume', bindingId: legacyBinding.id, nativeSessionId, missingItems: []
    })
    expect(cursorCalls.at(-1)).toMatchObject({
      providerId: 'pi', agentProfileId: 'pi:rotom', nativeSessionId
    })

    const result = await service.send({
      conversationId: conversation.id,
      expectedRevision: preview.revision,
      expectedContinuationKey: newKey,
      commandId: 'migrate-1',
      prompt: '继续',
      providerId: 'rotom',
      agentProfileId: 'rotom:default',
      selectedItems: []
    })
    expect(result).toMatchObject({ status: 'accepted' })
    expect(started).toHaveLength(1)
    expect(started[0]!.target).toMatchObject(newTarget)
    expect(started[0]!.resumeSessionId).toBe(nativeSessionId)
    expect(started[0]!.legacyRotomFrom).toBe('pi:rotom')
    expect(started[0]!.historicalContext).toBeUndefined()

    const migrated = (await store.read(conversation.id))!
    expect(migrated.bindings).toHaveLength(2)
    expect(migrated.bindings.find((binding) => binding.id === legacyBinding.id)).toMatchObject({
      providerId: 'pi', agentProfileId: 'pi:rotom', nativeSessionId,
      retiredReason: expect.stringContaining('Rotom')
    })
    const successor = migrated.bindings.find((binding) => binding.id !== legacyBinding.id)!
    expect(successor).toMatchObject({
      ...newTarget, nativeSessionId, migratedFrom: legacyBinding.id
    })
    expect(successor.retiredReason).toBeUndefined()
    const turn = migrated.turns.at(-1)!
    expect(turn.origin === 'dispatch' && turn.bindingId).toBe(successor.id)
    // The old turn stays readable through the retired binding.
    expect(migrated.turns[0]!.bindingId).toBe(legacyBinding.id)
  })

  it('refuses legacy identities instead of falling back to plain Pi', async () => {
    const { service, conversation, started } = await setup()
    await expect(service.send({
      conversationId: conversation.id,
      expectedRevision: conversation.revision,
      expectedContinuationKey: oldKey,
      commandId: 'legacy-1',
      prompt: '旧客户端发送',
      providerId: 'pi',
      agentProfileId: 'pi:rotom',
      selectedItems: []
    })).rejects.toThrow('统一对话 Pi 必须选择已登记的 Agent Profile')
    const legacyCustom = await service.send({
      conversationId: conversation.id,
      expectedRevision: conversation.revision,
      expectedContinuationKey: oldKey,
      commandId: 'legacy-2',
      prompt: '旧客户端发送',
      providerId: 'pi',
      agentProfileId: 'pi:0123456789abcdef',
      selectedItems: []
    })
    expect(legacyCustom).toMatchObject({ status: 'not_sent', reason: expect.stringContaining('只读') })
    expect(started).toHaveLength(0)
  })
})
