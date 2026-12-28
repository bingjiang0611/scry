import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { normalizeAgentForkSessionRequest, type AgentPermissionMode } from '../../shared/runtime'
import { createAppSessionStore } from '../app-store'
import { attachmentSessionRunIds } from '../attachment-store'
import * as discovery from '../claude-locate'
import { ConversationStore } from '../conversation-store'
import { ContextAdmission } from '../context-admission'
import { ProviderOperationGate } from '../provider-operation-gate'
import { RunRegistry } from '../run-registry'
import { fixtureSource, withRotomFixture } from '../providers/pi-test-fixture'
import { runSessionFork } from '../remote/host-controller-session'
import { parseRouting } from '../remote/host-controller-routing'
import { configureStorage } from '../storage-paths'
import { readTraceArchive, readTraceArchiveAsync, traceArchiveTurnPath, upsertTraceArchiveTurn } from '../transcript-archive'
import { traceArchiveMetadataDir, traceArchiveMetadataPath } from '../transcript-archive-paths'
import { restoreTraceArchiveTurn } from '../session-history'
import { createPiProfileRuntime } from './pi-profiles'
import { createProviderRuntime } from './provider-runtime'
import { createForkOperations } from './run-fork'
import { cloneForkArchiveTurns } from './archive'
import { prepareRunFrontdoor, type AppRunStartOptions } from './run-frontdoor'
import { prepareRunAdmission } from './run-admission'
import { routingDetail } from './daemon-run-surface'

const sourceSessionId = 'pi-session-1'
const image = {
  storage: 'inline' as const, kind: 'image' as const, mimeType: 'image/png' as const, name: 'first.png',
  dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64')
}
const boundary = { sourceSessionId, sourceRunId: 'run-active', sourceProviderTurnId: 'active-user', sourceForkTurnId: 'active-user' }
const edit = {
  replaceRunId: 'run-last', replaceProviderTurnId: 'abandoned-user', replaceForkTurnId: 'abandoned-user',
  previousProviderTurnId: 'active-user', previousForkTurnId: 'active-user'
}

async function fixture(cwd: string, executable: string, options: {
  legacy?: boolean
  sourceProfile?: string
  remoteMode?: AgentPermissionMode
  sourceMode?: AgentPermissionMode
  missingControls?: boolean
  omitSession?: boolean
  archived?: boolean
  discarded?: boolean
  earlierTurn?: 'intact' | 'corrupt' | 'corrupt-during-handshake' | 'changed-during-handshake'
} = {}) {
  const providerId = options.legacy ? 'pi' as const : 'rotom' as const
  const agentProfileId = options.legacy ? 'pi:rotom' : 'rotom:default'
  const target = { providerId, agentProfileId, cwd }
  if (options.earlierTurn) {
    const prior = {
      runId: 'run-first', providerTurnId: 'first-user', forkTurnId: 'first-user', agentProfileId,
      userText: 'first', done: true, status: 'completed' as const, ts: 0, items: [], attachments: [image]
    }
    expect(upsertTraceArchiveTurn({
      cwd, sessionId: sourceSessionId, providerId, runtimeProvider: 'pi_rpc', userDataDir: cwd, turn: prior
    })).toBe(true)
    const file = traceArchiveTurnPath(cwd, cwd, sourceSessionId, providerId, prior)
    const bytes = readFileSync(file, 'utf8')
    if (options.earlierTurn === 'corrupt') writeFileSync(file, '{')
    const damage = options.earlierTurn === 'changed-during-handshake'
      ? bytes.replace('"userText":"first"', '"userText":"other"') : '{'
    const probe = "else if (command.type === 'get_entries') {"
    // The provider reads the live history after admission. Replace the source before replying.
    const script = fixtureSource
      .replace("id: 'active-user', parentId: null", "id: 'active-user', parentId: 'first-assistant'")
      .replace('const entries = [', `const entries = [
        { type: 'message', id: 'first-user', parentId: null, message: { role: 'user' } },
        { type: 'message', id: 'first-assistant', parentId: 'first-user', message: { role: 'assistant' } },`)
    writeFileSync(executable, options.earlierTurn.endsWith('-during-handshake')
      ? script.replace(probe, `${probe}\n require('node:fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(damage)})`)
      : script)
  }
  configureStorage({ userDataDir: cwd, appPath: cwd })
  vi.spyOn(discovery, 'warmShellEnv').mockResolvedValue({})
  vi.spyOn(discovery, 'detectAgentsFast').mockReturnValue([{ id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: executable }])
  const { providerRegistry } = createProviderRuntime({
    ...createPiProfileRuntime({ userDataDir: cwd }), homeDir: cwd, userDataDir: cwd, appPath: cwd,
    resourcesPath: cwd, appVersion: '1.0.0', isPackaged: false
  })
  const sessionByContext = new Map([['context', sourceSessionId]])
  const store = createAppSessionStore(cwd)
  if (!options.omitSession) store.record({ ...target, externalSessionId: sourceSessionId, runtimeProvider: 'pi_rpc', prompt: 'source' })
  if (options.archived) expect(store.setArchived({ ...target, externalSessionId: sourceSessionId }, true)).toBe(true)
  const originalRows = store.load()
  for (const [index, id] of ['active-user', 'abandoned-user'].entries()) {
    const runId = index ? edit.replaceRunId : boundary.sourceRunId
    expect(upsertTraceArchiveTurn({
      cwd, sessionId: sourceSessionId, providerId, runtimeProvider: 'pi_rpc', userDataDir: cwd,
      turn: {
        runId, agentProfileId: options.sourceProfile ?? agentProfileId, providerTurnId: id, forkTurnId: id,
        userText: 'source', done: true, status: 'completed', ts: index + 1,
        ...(options.discarded ? { discardedAt: 25 } : {}),
        items: options.missingControls ? [] : [{
          id: 'controls', stage: 'runtime:controls', kind: 'harness', runId, ts: '2026-12-01T00:00:00Z',
          input: { permissionMode: 'full_access', effectivePermissionMode: options.sourceMode ?? 'full_access' }
        }]
      }
    })).toBe(true)
  }
  const operations = createForkOperations({
    providerRegistry, sessionByContext, providerOperationGate: new ProviderOperationGate(),
    contextAdmission: new ContextAdmission(), getCurrentCwd: () => cwd, resolveKnownProjectDirectory: path => path,
    getStartupManagedRecovery: async () => {}, assertLegacyConversationWriteAllowed: async () => {},
    providerContextKey: () => 'context', unsettledRuns: () => [], appSessionStore: () => store,
    rememberProject: () => {}, resetSessionContext: () => {}, invalidateSessionHistoryLoad: () => {},
    configuredRemotePermissionMode: () => options.remoteMode
  })
  const local = (permissionMode?: AgentPermissionMode) =>
    operations.forkSessionWithAuthority(normalizeAgentForkSessionRequest({ ...target, ...boundary, permissionMode }))
  const remote = (permissionMode?: AgentPermissionMode, authorize = () => {}) =>
    runSessionFork({
      authorizeDevice: authorize, workspace: { authorize: dir => dir }, gateway: { grantScope: () => 'remote' },
      sessionFork: operations.forkSessionWithAuthority, sessionDelete: undefined, sessionAction: undefined
    }, 'peer', { ...target, ...boundary, permissionMode })
  const replace = async (permissionMode?: AgentPermissionMode, options: AppRunStartOptions = { origin: 'remote', grantScope: 'local' }) => {
    const request = { ...target, prompt: 'edit', permissionMode, forkLastTurn: edit, expectedExternalSessionId: sourceSessionId }
    const shared = { providerRegistry, providerContextKey: () => 'context', appSessionStore: () => store }
    const frontdoor = prepareRunFrontdoor(request, options, {
      ...shared, isShuttingDown: false, currentCwd: cwd, resolveRemoteProjectDirectory: path => path,
      resolveKnownProjectDirectory: path => path, providerOperationGate: new ProviderOperationGate()
    })
    try {
      const admitted = await prepareRunAdmission(frontdoor, options, {
        ...shared, sessionByContext, isShuttingDown: () => false, getStartupManagedRecovery: async () => {},
        sessionRevisionByContext: new Map(), sessionAliasesByContext: new Map(), providerSessionKey: () => 'session',
        resetSessionContext: () => {}, runs: new RunRegistry(), deletingSessions: new Set(),
        conversationStore: () => new ConversationStore(cwd), assertLegacyConversationWriteAllowed: async () => {},
        recordingBlockedSessions: new Map()
      })
      return admitted.resume
    } finally {
      frontdoor.startLease?.release()
    }
  }
  const managed = () => {
    const binding = { id: 'binding', providerId, agentProfileId, continuationKey: 'fixture', nativeSessionId: sourceSessionId }
    const turn = {
      origin: 'imported' as const, ordinal: 2, runId: boundary.sourceRunId, bindingId: binding.id,
      archive: { sessionId: sourceSessionId }, items: [], nativeItems: []
    }
    return operations.forkManagedConversation({
      source: { version: 1, id: 'conversation', revision: 1, cwd, bindings: [binding], turns: [turn] },
      binding, turn, permissionMode: 'full_access', beforeFork: async () => {}
    })
  }
  return { local, remote, replace, managed, sessionByContext, store, originalRows, dispose: () => providerRegistry.dispose() }
}

async function withFork(options: Parameters<typeof fixture>[2], check: (ops: Awaited<ReturnType<typeof fixture>>, cwd: string) => Promise<void>) {
  try {
    await withRotomFixture(async ({ executable }, directory) => {
      const cwd = realpathSync(directory)
      const ops = await fixture(cwd, executable, options)
      try { await check(ops, cwd) } finally { await ops.dispose() }
    })
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  }
}

function expectUntouched(ops: Awaited<ReturnType<typeof fixture>>, cwd: string) {
  expect(existsSync(join(cwd, 'fixture-starts'))).toBe(false)
  expect(ops.sessionByContext.get('context')).toBe(sourceSessionId)
  expect(ops.store.load()).toEqual(ops.originalRows)
}

it.each([false, true])('blocks disabled Rotom before either native fork (legacy Pi alias=%s)', async legacy => {
  vi.stubEnv('SCRY_DISABLED_PROVIDERS', 'rotom')
  await withFork({ legacy }, async (ops, cwd) => {
    await expect(ops.local('full_access')).rejects.toThrow('SCRY_DISABLED_PROVIDERS')
    await expect(ops.replace('full_access')).rejects.toThrow('SCRY_DISABLED_PROVIDERS')
    expectUntouched(ops, cwd)
  })
})

it.each([false, true])('requires explicit local full access before either native fork (legacy Pi alias=%s)', async legacy => {
  await withFork({ legacy }, async (ops, cwd) => {
    await expect(ops.local()).rejects.toThrow('完全访问')
    await expect(ops.replace('auto_review')).rejects.toThrow('完全访问')
    expectUntouched(ops, cwd)
    await expect(ops.local('full_access')).resolves.toEqual({ externalSessionId: 'pi-session-cloned' })
    await expect(ops.replace('full_access')).resolves.toBe('pi-session-forked')
    expect(ops.sessionByContext.get('context')).toBe('pi-session-forked')
    const commands = readFileSync(join(cwd, 'fixture-commands'), 'utf8').trim().split('\n')
      .map(line => (JSON.parse(line) as { type: string }).type)
    expect(commands.filter(cmd => cmd === 'clone' || cmd === 'fork')).toEqual(['clone', 'fork'])
  })
})

it('cannot escalate a native fork when run controls are disabled', async () => {
  vi.stubEnv('SCRY_RUN_CONTROLS', '0')
  await withFork({}, async (ops, cwd) => {
    await expect(ops.local('full_access')).rejects.toThrow()
    await expect(ops.replace('full_access')).rejects.toThrow()
    expectUntouched(ops, cwd)
  })
})

it('refuses an edit when host policy restricts the permission claimed in a local request', async () => {
  await withFork({}, async (ops, cwd) => {
    await expect(ops.replace('full_access', {
      origin: 'remote', grantScope: 'local', permissionModeOverride: 'default'
    })).rejects.toThrow()
    expectUntouched(ops, cwd)
  })
})

it('also rejects disabled execution for an in-process edit', async () => {
  vi.stubEnv('SCRY_DISABLED_PROVIDERS', 'rotom')
  await withFork({}, async (ops, cwd) => {
    await expect(ops.replace('full_access', { origin: 'local' })).rejects.toThrow('SCRY_DISABLED_PROVIDERS')
    expectUntouched(ops, cwd)
  })
})

it('rejects device and unproven edit requests even when the payload declares full access', async () => {
  await withFork({}, async (ops, cwd) => {
    await expect(ops.replace('full_access', { origin: 'remote', grantScope: 'remote' })).rejects.toThrow()
    await expect(ops.replace('full_access', { origin: 'remote' })).rejects.toThrow()
    expectUntouched(ops, cwd)
    await expect(ops.replace('full_access', { origin: 'local' })).resolves.toBe('pi-session-forked')
  })
})

it('passes the edit and permission through the local ledger and refuses a device edit or conflicting identity', () => {
  const request = {
    providerId: 'rotom' as const, agentProfileId: 'rotom:default', permissionMode: 'full_access' as const,
    prompt: 'edit', forkLastTurn: edit, expectedExternalSessionId: sourceSessionId
  }
  const detail = routingDetail(request, '/workspace')
  expect(parseRouting(detail, 'local')).toMatchObject({
    resume: sourceSessionId, expectedExternalSessionId: sourceSessionId, forkLastTurn: edit, permissionMode: 'full_access'
  })
  expect(() => parseRouting(detail, 'remote')).toThrow()
  expect(() => parseRouting(JSON.stringify({ ...request, resume: 'other' }), 'local')).toThrow()
})

it('rechecks the grant at native mutation after the RPC handshake', async () => {
  await withFork({ remoteMode: 'full_access' }, async (ops, cwd) => {
    const authorize = () => {
      if (existsSync(join(cwd, 'fixture-commands'))) throw new Error('revoked')
    }
    await expect(ops.remote('full_access', authorize)).rejects.toThrow('revoked')
    const cmds = readFileSync(join(cwd, 'fixture-commands'), 'utf8')
    expect(cmds).toContain('get_entries')
    expect(cmds).not.toMatch(/"type":"(?:clone|fork)"/)
    expect(ops.store.load().map(row => row.externalSessionId)).toEqual([sourceSessionId])
  })
})

it.each([
  { remoteMode: undefined }, { remoteMode: 'default' as const },
  { remoteMode: 'full_access' as const, sourceMode: 'default' as const },
  { remoteMode: 'full_access' as const, sourceProfile: 'rotom:0123456789abcdef' },
  { remoteMode: 'full_access' as const, missingControls: true },
  { remoteMode: 'full_access' as const, archived: true },
  { remoteMode: 'full_access' as const, discarded: true },
  { remoteMode: 'full_access' as const, omitSession: true }
])('refuses remote access unsupported by the host, catalog or source turn (%o)', async options => {
  await withFork(options, async (ops, cwd) => {
    await expect(ops.remote('full_access')).rejects.toThrow()
    expectUntouched(ops, cwd)
  })
})

it('requires remote consent as well as host and source authorization, then clones only the selected prefix', async () => {
  await withFork({ remoteMode: 'full_access' }, async (ops, cwd) => {
    await expect(ops.remote()).rejects.toThrow()
    expectUntouched(ops, cwd)
    await expect(ops.remote('full_access')).resolves.toEqual({ externalSessionId: 'pi-session-cloned' })
    const copy = readTraceArchive({ userDataDir: cwd, providerId: 'rotom', cwd, sessionId: 'pi-session-cloned' })
    expect(copy?.turns).toHaveLength(1)
    expect(copy?.turns[0]).toMatchObject({ agentProfileId: 'rotom:default', providerTurnId: 'active-user' })
  })
})

it.each(['local', 'replace', 'managed'] as const)('refuses %s before startup if an earlier archive segment is corrupt', async operation => {
  await withFork({ earlierTurn: 'corrupt' }, async (ops, cwd) => {
    const source = { userDataDir: cwd, providerId: 'rotom' as const, cwd, sessionId: sourceSessionId }
    const readable = await readTraceArchiveAsync(source)
    expect(readable?.turns.map(turn => turn.runId)).toEqual(['run-active', 'run-last'])
    await expect(ops[operation]('full_access')).rejects.toThrow(/归档/)
    expectUntouched(ops, cwd)
    for (const sessionId of ['pi-session-cloned', 'pi-session-forked']) {
      expect(readTraceArchive({ ...source, sessionId })).toBeNull()
    }
  })
})

it.each(['local', 'replace', 'managed'] as const)('rechecks %s before native mutation when an earlier segment changes during startup', async operation => {
  await withFork({ earlierTurn: operation === 'local' ? 'changed-during-handshake' : 'corrupt-during-handshake' }, async (ops, cwd) => {
    await expect(ops[operation]('full_access')).rejects.toThrow(/归档/)
    const commands = readFileSync(join(cwd, 'fixture-commands'), 'utf8')
    expect(commands).toContain('get_entries')
    expect(commands).not.toMatch(/"type":"(?:clone|fork)"/)
    expect(ops.sessionByContext.get('context')).toBe(sourceSessionId)
    expect(ops.store.load()).toEqual(ops.originalRows)
  })
})

it('copies both source turns through the selected boundary while excluding the replaced turn', async () => {
  await withFork({ earlierTurn: 'intact' }, async (ops, cwd) => {
    const { externalSessionId } = await ops.local('full_access')
    const replacement = await ops.replace('full_access')
    const source = { userDataDir: cwd, providerId: 'rotom' as const, cwd }
    for (const sessionId of [externalSessionId, replacement!]) {
      const copied = await readTraceArchiveAsync({ ...source, sessionId }, undefined, true)
      expect(copied?.turns.map(turn => turn.providerTurnId)).toEqual(['first-user', 'active-user'])
      expect(copied?.turns.map(turn => turn.userText)).toEqual(['first', 'source'])
      expect(copied?.turns[0].attachments?.[0]).toMatchObject({ storage: 'blob' })
      expect(restoreTraceArchiveTurn(copied!.turns[0], { userDataDir: cwd }).attachments?.[0].dataBase64).toBe(image.dataBase64)
      expect(attachmentSessionRunIds(cwd, { cwd, sessionId, providerId: 'rotom' })).toEqual([copied!.turns[0].runId])
    }
    expect(readTraceArchive({ ...source, sessionId: sourceSessionId })?.turns.map(turn => turn.runId))
      .toEqual(['run-first', 'run-active', 'run-last'])
  })
})

it('rolls back only its own attachments on a collision while publishing the staged branch', async () => {
  await withFork({ earlierTurn: 'intact' }, async (ops, cwd) => {
    const target = { providerId: 'rotom' as const, cwd, sessionId: 'pi-session-cloned' }
    const existing = traceArchiveMetadataDir(cwd, cwd, target.sessionId, target.providerId)
    mkdirSync(existing, { recursive: true })
    const marker = traceArchiveMetadataPath(existing, `turn-${'a'.repeat(64)}.json`)
    writeFileSync(marker, 'another writer')
    await expect(ops.local('full_access')).rejects.toThrow(/归档/)
    expect(readFileSync(marker, 'utf8')).toBe('another writer')
    expect(readTraceArchive({ userDataDir: cwd, ...target })).toBeNull()
    expect(attachmentSessionRunIds(cwd, target)).toEqual([])
    expect(ops.store.load()).toEqual(ops.originalRows)
  })
})

it('never merges a new branch into an existing archive when the Provider reuses a target id', async () => {
  await withFork({}, async (ops, cwd) => {
    const target = { userDataDir: cwd, providerId: 'rotom' as const, cwd, sessionId: 'pi-session-cloned' }
    expect(upsertTraceArchiveTurn({
      ...target, runtimeProvider: 'pi_rpc',
      turn: { runId: 'existing', userText: 'earlier branch', done: true, status: 'completed', items: [] }
    })).toBe(true)
    const original = readTraceArchive(target)
    await expect(ops.local('full_access')).rejects.toThrow(/归档/)
    expect(readTraceArchive(target)).toEqual(original)
    expect(ops.store.load()).toEqual(ops.originalRows)
    expect(ops.sessionByContext.get('context')).toBe(sourceSessionId)
  })
})

it('publishes just one of two competing branch writers without losing the winner’s attachment', async () => {
  await withFork({}, async (_ops, cwd) => {
    const target = { providerId: 'rotom' as const, cwd, sessionId: 'same-target' }
    const writers = ['one', 'two']
    const results = await Promise.allSettled(writers.map(runId => cloneForkArchiveTurns({
      providerId: target.providerId, runtimeProvider: 'pi_rpc', cwd, targetSessionId: target.sessionId,
      turns: [{ runId, userText: runId, ts: 1, status: 'completed', done: true, items: [], attachments: [image] }]
    })))
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const winner = writers[results.findIndex(result => result.status === 'fulfilled')]
    const copy = await readTraceArchiveAsync({ ...target, userDataDir: cwd }, undefined, true)
    expect(copy?.turns.map(turn => turn.userText)).toEqual([winner])
    const turn = copy!.turns[0]
    expect(restoreTraceArchiveTurn(turn, { userDataDir: cwd }).attachments?.[0].dataBase64).toBe(image.dataBase64)
    expect(attachmentSessionRunIds(cwd, target)).toEqual([turn.runId])
  })
})
