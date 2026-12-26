import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationStore } from './conversation-store'
import { ConversationService, type ManagedConversationStart } from './conversation-service'
import type { ConversationSendRequest } from '../shared/conversation-api'
import type { AgentStartRequest } from '../shared/runtime'
import { ManagedLaunches, claimConversationLaunch } from './remote/managed-launches'
import { parseRouting } from './remote/host-controller-routing'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const roots: string[] = []

function request(conversationId: string, revision: number, commandId: string, prompt = 'hello'): ConversationSendRequest {
  return {
    conversationId,
    expectedRevision: revision,
    expectedContinuationKey: 'identity-a',
    commandId,
    prompt,
    providerId: 'codex',
    selectedItems: [],
    permissionMode: 'default'
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('conversation backend lane', () => {
  it('exposes only the latest accepted terminal outcome and clears stale success during a new turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-outcome-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    let outcome: 'completed' | 'failed' | 'interrupted' | 'cancelled' = 'completed'
    const service = new ConversationService({
      store: new ConversationStore(join(root, 'user-data')),
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, { managedConversation: managed }) => {
        managed.onProviderDispatchAttempt?.()
        const running = (await service.list(created.cwd))[0]
        expect(running.activeRunId).toBe(managed.runId)
        expect(running.lastRunOutcome).toBeUndefined()
        await managed.onTerminal({
          status: outcome,
          finalItems: [{ runId: managed.runId, itemId: 'user', contentHash: hash('hello') }],
          receipt: { contextHash: null, status: 'accepted', textHash: hash('hello'), nativeSessionId: 'native-a', source: 'codex_turn_start_response' },
          archive: { sessionId: 'archive-a' }
        })
        return { runId: managed.runId }
      }
    })
    const created = await service.create(cwd)
    expect(created.lastRunOutcome).toBeUndefined()
    for (const status of ['completed', 'failed', 'interrupted', 'cancelled'] as const) {
      outcome = status
      const current = (await service.list(created.cwd))[0]
      await service.send(request(created.id, current.revision, `outcome-${status}`))
      const terminal = (await service.list(created.cwd))[0]
      expect(terminal.lastRunOutcome).toBe(status)
      expect(terminal.activeRunId).toBeUndefined()
    }
  })

  it('validates untrusted wire fields before any Provider preparation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-schema-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    let identityCalls = 0
    let starts = 0
    const service = new ConversationService({
      store: new ConversationStore(join(root, 'user-data')),
      resolveContinuationKey: async () => { identityCalls++; return 'identity-a' },
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, { managedConversation }) => {
        starts++
        await managedConversation.onTerminal({ status: 'cancelled', finalItems: [] })
        return { runId: managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    const valid = request(created.id, created.revision, 'schema-command')
    for (const invalid of [null, [], { ...valid, attachments: [{}] }, { ...valid, attachments: 'not-an-array' },
      { ...valid, historyReader: { url: 'http://127.0.0.1/mcp' } }, { ...valid, resume: 'foreign-native' },
      { ...valid, permissionMode: 'invalid-mode' },
      { ...valid, agentProfileId: 'unimplemented-profile' }, { ...valid, providerId: 'cursor' },
      { ...valid, model: { id: 42 } }, { ...valid, selectedItems: [{ runId: 'r', itemId: 'user', contentHash: hash('body'), text: 'untrusted history' }] }]) {
      await expect(service.send(invalid)).rejects.toThrow()
    }
    await expect(service.preview(created.id, { providerId: 'codex', nativeSessionId: 'foreign' })).rejects.toThrow()
    expect(identityCalls).toBe(0)
    expect(starts).toBe(0)
    expect((await service.read(created.id)).summary.turnCount).toBe(0)
    await service.send(valid)
    expect(identityCalls).toBe(1)
    expect(starts).toBe(1)
  })

  it('admits Pi only with an explicit profile and keeps profile identity isolated from legacy adoption', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-pi-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const profileA = 'pi:0123456789abcdef'
    const profileB = 'pi:fedcba9876543210'
    const service = new ConversationService({
      store: new ConversationStore(join(root, 'user-data')),
      resolveContinuationKey: async ({ agentProfileId }) => `${agentProfileId}-identity`,
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, { managedConversation }) => {
        await managedConversation.onTerminal({ status: 'cancelled', finalItems: [] })
        return { runId: managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    await expect(service.preview(created.id, { providerId: 'pi' })).rejects.toThrow('Agent Profile')
    await expect(service.preview(created.id, { providerId: 'claude', agentProfileId: profileA })).rejects.toThrow('默认配置')
    const preview = await service.preview(created.id, { providerId: 'pi', agentProfileId: profileA })
    expect(preview.target).toEqual({ providerId: 'pi', agentProfileId: profileA, continuationKey: `${profileA}-identity` })
    const started = await service.send({
      ...request(created.id, created.revision, 'pi-profile-a'), providerId: 'pi', agentProfileId: profileA,
      expectedContinuationKey: `${profileA}-identity`
    })
    expect(started).toMatchObject({ status: 'accepted', disposition: 'created' })
    const after = await service.read(created.id)
    await expect(service.send({
      ...request(created.id, after.summary.revision, 'pi-profile-b'), providerId: 'pi', agentProfileId: profileB,
      expectedContinuationKey: `${profileB}-identity`
    })).resolves.toMatchObject({ status: 'accepted', disposition: 'created' })
  })

  it('writes intent before dispatch and settles accepted input through the canonical runner seam', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-service-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    const calls: string[] = []
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, options) => {
        const managed = options.managedConversation
        const record = managed.onProviderDispatchAttempt
        record?.()
        calls.push('dispatch')
        await managed.onTerminal({
          status: 'completed',
          finalItems: [{ runId: managed.runId, itemId: 'user', contentHash: hash('hello') }],
          receipt: {
            contextHash: null,
            status: 'accepted',
            textHash: hash('hello'),
            nativeSessionId: 'native-a',
            source: 'codex_turn_start_response'
          },
          archive: { sessionId: 'archive-a', providerTurnId: 'turn-a' }
        })
        return { runId: managed.runId }
      }
    })
    const created = await service.create(cwd)
    const started = await service.send(request(created.id, created.revision, 'command-accept-1'))
    expect(started).toMatchObject({ status: 'accepted', disposition: 'created' })
    expect(calls).toEqual(['dispatch'])
    const persisted = await store.read(created.id)
    expect(persisted?.turns[0]).toMatchObject({
      delivery: { status: 'accepted', nativeSessionId: 'native-a' },
      archive: { sessionId: 'archive-a', providerTurnId: 'turn-a' }
    })
  })

  it('does not dispatch cancellation, then permits a later valid send with a fresh durable intent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-service-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    let attempts = 0
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, options) => {
        attempts++
        if (attempts === 1) throw new Error('cancelled before provider dispatch')
        await options.managedConversation.onTerminal({
          status: 'completed',
          finalItems: [{ runId: options.managedConversation.runId, itemId: 'user', contentHash: hash('hello') }],
          receipt: { contextHash: null, status: 'accepted', textHash: hash('hello'), nativeSessionId: 'native-a', source: 'codex_turn_start_response' },
          archive: { sessionId: 'archive-valid' }
        })
        return { runId: options.managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    // A runner refusal before the dispatch attempt is a typed not-sent answer, not an
    // unknown one: the caller may resend with a fresh command.
    await expect(service.send(request(created.id, created.revision, 'command-cancel-1')))
      .resolves.toEqual({ status: 'not_sent', reason: 'cancelled before provider dispatch' })
    const afterCancel = await store.read(created.id)
    const valid = await service.send(request(created.id, afterCancel!.revision, 'command-valid-1'))
    expect(valid).toMatchObject({ status: 'accepted' })
    const persistedTurns = (await store.read(created.id))?.turns.filter((turn) => turn.origin === 'dispatch')
    expect(persistedTurns?.map((turn) => turn.delivery.status)).toEqual(['not_sent', 'accepted'])
  })

  it('records a terminal before Provider entry as not_sent, not an unknown delivery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-pre-dispatch-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    const service = new ConversationService({
      store, resolveContinuationKey: async () => 'identity-a', supportsHistoricalInput: () => true,
      startAppRun: async (_request, { managedConversation }) => {
        // Main may register a run and cancel/reject its frozen identity before
        // registry.run. No receipt is expected because Provider was never called.
        await managedConversation.onTerminal({ status: 'cancelled', finalItems: [] })
        return { runId: managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    await service.send(request(created.id, created.revision, 'before-dispatch-command'))
    expect((await store.read(created.id))?.turns[0]).toMatchObject({ items: [], delivery: { status: 'not_sent' } })
    expect((await service.preview(created.id, { providerId: 'codex' })).continuation).toEqual({ kind: 'fresh', missingItems: [] })
    expect((await service.read(created.id)).summary.blockedReason).toBeUndefined()
  })

  it('answering a duplicate ignores plan state but never upgrades a pending or unknown attempt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-service-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    let terminal: ((value: Parameters<NonNullable<import('./conversation-service').ManagedConversationStart['onTerminal']>>[0]) => Promise<void>) | undefined
    let dispatches = 0
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, options) => {
        dispatches++
        terminal = options.managedConversation.onTerminal
        return { runId: options.managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    const first = await service.send(request(created.id, created.revision, 'command-retry-1'))
    if (first.status !== 'accepted') throw new Error('the first attempt must be accepted')
    // A pending attempt is not evidence of delivery: the retry is answered as unknown and
    // never re-dispatched, even though the revision advanced.
    await expect(service.send({ ...request(created.id, 999, 'command-retry-1'), }))
      .rejects.toThrow('该命令的投递结果尚未确认')
    expect(dispatches).toBe(1)
    await terminal!({ status: 'failed', finalItems: [], receipt: { contextHash: null, status: 'unknown', textHash: hash('hello'), reason: '没有可归属的接收回执' } })
    expect((await store.read(created.id))?.turns.find((turn) => turn.origin === 'dispatch')?.delivery).toMatchObject({ status: 'unknown' })
    await expect(service.send({ ...request(created.id, 999, 'command-retry-1'), }))
      .rejects.toThrow('该命令的投递结果尚未确认')
    expect(dispatches).toBe(1)

    // A second conversation proves completed duplicates are also independent of
    // the mutated revision/continuation plan.
    const second = await service.create(cwd)
    const completed = await service.send(request(second.id, second.revision, 'command-complete-1'))
    if (completed.status !== 'accepted') throw new Error('the completed attempt must be accepted')
    await terminal!({
      status: 'completed', finalItems: [{ runId: completed.runId, itemId: 'user', contentHash: hash('hello') }],
      receipt: { contextHash: null, status: 'accepted', textHash: hash('hello'), nativeSessionId: 'native-a', source: 'codex_turn_start_response' },
      archive: { sessionId: 'archive-complete' }
    })
    const completeDuplicate = await service.send({ ...request(second.id, 999, 'command-complete-1'), })
    expect(completeDuplicate).toEqual({ status: 'accepted', runId: completed.runId, disposition: 'duplicate' })
  })

  it('scopes identical native IDs by Provider instead of hiding both local aliases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-service-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    await store.create(cwd, { target: { providerId: 'claude', continuationKey: 'claude-a' }, nativeSessionId: 'same-native', turns: [] })
    await store.create(cwd, { target: { providerId: 'codex', continuationKey: 'codex-a' }, nativeSessionId: 'same-native', turns: [] })
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, options) => ({ runId: options.managedConversation.runId })
    })
    const canonicalCwd = (await store.list())[0].cwd
    const aliases = await service.nativeSessionAliases(canonicalCwd)
    expect(aliases).toHaveLength(2)
    expect([...aliases].map((alias) => alias.split('\0')[0]).sort()).toEqual(['claude', 'codex'])
  })

  it('rejects stale revision, durable duplicates, and changed account identity before spawning', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-service-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    let identity = 'identity-a'
    let dispatches = 0
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => identity,
      supportsHistoricalInput: () => true,
      startAppRun: async (_request, options) => {
        dispatches++
        await options.managedConversation.onTerminal({
          status: 'completed',
          finalItems: [{ runId: options.managedConversation.runId, itemId: 'user', contentHash: hash('hello') }],
          receipt: { contextHash: null, status: 'accepted', textHash: hash('hello'), nativeSessionId: 'native-a', source: 'codex_turn_start_response' },
          archive: { sessionId: 'archive-a' }
        })
        return { runId: options.managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    await expect(service.send(request(created.id, created.revision + 1, 'command-stale-1')))
      .resolves.toEqual({ status: 'not_sent', reason: '对话已变化，请重新预览' })
    const started = await service.send(request(created.id, created.revision, 'command-duplicate-1'))
    expect(started).toMatchObject({ status: 'accepted', disposition: 'created' })
    const duplicate = await service.send(request(created.id, created.revision, 'command-duplicate-1'))
    expect(duplicate).toMatchObject({ status: 'accepted', disposition: 'duplicate' })
    identity = 'identity-b'
    const current = await store.read(created.id)
    await expect(service.send(request(created.id, current!.revision, 'command-account-1')))
      .resolves.toEqual({ status: 'not_sent', reason: 'Provider 接续身份已变化，请重新预览' })
    expect(dispatches).toBe(1)
  })

  it('answers rows and the owned-native filter from one store read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-catalog-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async () => ({ runId: 'run-unused' })
    })
    await service.create(cwd)
    let reads = 0
    const list = store.list.bind(store)
    store.list = async (projectCwd: string) => {
      reads++
      return list(projectCwd)
    }
    const catalog = await service.listCatalog(await realpath(cwd))
    expect(reads).toBe(1)
    expect(catalog.conversations).toHaveLength(1)
    expect(catalog.ownedNativeAliases.size).toBe(0)
    // The two legacy accessors share the same seam instead of reading the store twice.
    await service.list(await realpath(cwd))
    await service.nativeSessionAliases(await realpath(cwd))
    expect(reads).toBe(3)
  })

  it('routes a corrected legacy send through local routing and launch claim without accepting stale over-limit values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-conversation-routing-'))
    roots.push(root)
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const store = new ConversationStore(join(root, 'user-data'))
    const launches = new ManagedLaunches<ManagedConversationStart>()
    const routed: Array<{ request: AgentStartRequest; routing: ReturnType<typeof parseRouting> }> = []
    let starts = 0
    const service = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      startAppRun: async (request, { managedConversation }) => {
        starts++
        let detail = ''
        const pending = launches.start(request, managedConversation, (_intentId, value) => {
          detail = value
          return { runId: managedConversation.runId }
        })
        const routing = parseRouting(detail, 'local')
        const launch = claimConversationLaunch((runId) => launches.take(runId), routing)
        launch.started(managedConversation.runId)
        await pending
        routed.push({ request: launch.request, routing })
        await managedConversation.onTerminal({ status: 'cancelled', finalItems: [] })
        return { runId: managedConversation.runId }
      }
    })
    const created = await service.create(cwd)
    const corrected = {
      providerId: 'opencode' as const,
      model: { id: 'm'.repeat(128), providerId: 'u'.repeat(128) },
      effort: 'e'.repeat(64),
      permissionMode: 'full_access' as const
    }
    await expect(service.send({
      ...request(created.id, created.revision, 'command-stale-model-1'),
      ...corrected, model: { ...corrected.model, id: 'm'.repeat(129) }
    })).rejects.toThrow('统一对话模型或 effort 参数无效')
    expect(starts).toBe(0)

    await expect(service.send({
      ...request(created.id, created.revision, 'command-corrected-model-1'), ...corrected
    })).resolves.toMatchObject({ status: 'accepted', disposition: 'created' })
    expect(starts).toBe(1)
    expect(routed).toHaveLength(1)
    expect(routed[0]!.request).toMatchObject(corrected)
    expect(routed[0]!.routing).toMatchObject({
      providerId: 'opencode', modelId: corrected.model.id, modelProviderId: corrected.model.providerId,
      effort: corrected.effort, permissionMode: 'full_access'
    })
  })
})
