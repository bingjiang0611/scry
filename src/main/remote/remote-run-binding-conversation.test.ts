import { describe, expect, it, vi } from 'vitest'
import { createRemoteRunBinding, type RemoteRunBindingDependencies } from './remote-run-binding'
import type { ManagedLaunch } from './managed-launches'
import type { ManagedConversationStart } from '../conversation-service-deps'
import type { AgentStartRequest } from '../../shared/runtime'

// Daemon mode `conversation:send`: the ledger intent carries only a marker, and the
// dispatch runs the launch the daemon prepared in memory, under the turn's own run id.

type StartInput = Parameters<NonNullable<RemoteRunBindingDependencies['startAppRun']>>[0]
const marker = { conversationId: 'conversation-1', runId: 'turn-run-1' }
const image = { kind: 'image' as const, name: 'a.png', mimeType: 'image/png' as const, dataBase64: 'AA==', size: 1 }
const request: AgentStartRequest = { prompt: 'continue', providerId: 'claude', cwd: '/w', attachments: [image] }

function launch(overrides: Partial<AgentStartRequest> = {}) {
  const managedConversation = { conversationId: marker.conversationId, runId: marker.runId } as unknown as ManagedConversationStart
  const value: ManagedLaunch<ManagedConversationStart> = { request: { ...request, ...overrides }, managedConversation, started: vi.fn(), failed: vi.fn() }
  return value
}

const routing = { cwd: '/w', providerId: 'claude', prompt: 'continue', conversation: marker }

describe('remote run binding: conversation runs', () => {
  it('runs the prepared launch under the conversation turn run id', async () => {
    const prepared = launch()
    const progress = vi.fn()
    const startAppRun = vi.fn(async (input: StartInput) => {
      input.onStarted?.(input.runId)
      return { status: 'completed' as const, recording: 'committed' as const }
    })
    const managedLaunch = vi.fn(() => prepared)
    const start = createRemoteRunBinding({ startAppRun, managedLaunch, nextScryRunId: () => 'minted-id' })
    await start({ runId: 'ledger-1', routing, progress, output: vi.fn(), grantScope: 'local' })
    expect(managedLaunch).toHaveBeenCalledWith(marker.runId)
    const input = startAppRun.mock.calls[0]![0]
    expect(input.runId).toBe(marker.runId)
    // The App's original request and attachments, not the ledger's inlined copy.
    expect(input.request).toBe(prepared.request)
    expect(input.providerPrompt).toBeUndefined()
    expect(input.managedConversation).toBe(prepared.managedConversation)
    expect(prepared.started).toHaveBeenCalledWith(marker.runId)
    expect(prepared.failed).not.toHaveBeenCalled()
    expect(progress).toHaveBeenCalledWith(expect.stringContaining(`"scryRunId":"${marker.runId}"`))
  })

  it('announces the verified profile so the App can read a profiled conversation run', async () => {
    const profile = 'pi:0123456789abcdef'
    const prepared = launch({ providerId: 'pi', agentProfileId: profile })
    const progress = vi.fn()
    const startAppRun = vi.fn(async () => ({ status: 'completed' as const, recording: 'committed' as const }))
    await createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
      runId: 'ledger-profile', routing: { ...routing, providerId: 'pi', agentProfileId: profile },
      progress, output: vi.fn(), grantScope: 'local'
    })
    expect(JSON.parse(progress.mock.calls[0]![0])).toMatchObject({
      event: 'bound', scryRunId: marker.runId, providerId: 'pi', agentProfileId: profile
    })
  })

  it('does not persist the legacy migration when admission refuses the run', async () => {
    const legacyRotomFrom = 'pi:0123456789abcdef'
    const rotomProfile = 'rotom:0123456789abcdef'
    const prepared = launch({ providerId: 'rotom', agentProfileId: rotomProfile })
    prepared.managedConversation.legacyRotomFrom = legacyRotomFrom
    const progress = vi.fn()
    const startAppRun = vi.fn(async () => { throw new Error('admission refused') })
    await expect(createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
      runId: 'ledger-migration',
      routing: { ...routing, providerId: 'rotom', agentProfileId: rotomProfile, resume: 'native-legacy' },
      progress, output: vi.fn(), grantScope: 'local'
    })).rejects.toThrow('admission refused')
    const sessionMarkers = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
      .filter((marker) => marker.event === 'session')
    expect(sessionMarkers.some((marker) => 'legacyRotomFrom' in marker)).toBe(false)
    expect(prepared.failed).toHaveBeenCalledWith(expect.objectContaining({ message: 'admission refused' }))
  })

  it('announces the verified legacy Pi profile only once the Provider binds the resumed session', async () => {
    const legacyRotomFrom = 'pi:0123456789abcdef'
    const rotomProfile = 'rotom:0123456789abcdef'
    const prepared = launch({ providerId: 'rotom', agentProfileId: rotomProfile })
    prepared.managedConversation.resumeSessionId = 'native-legacy'
    prepared.managedConversation.legacyRotomFrom = legacyRotomFrom
    const progress = vi.fn()
    let atStart: Array<Record<string, unknown>> = []
    const startAppRun = vi.fn(async (input: StartInput) => {
      atStart = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
      input.onStarted?.(input.runId)
      input.onSession?.('native-legacy')
      return { status: 'completed' as const, recording: 'committed' as const }
    })
    await createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
      runId: 'ledger-migration',
      routing: { ...routing, providerId: 'rotom', agentProfileId: rotomProfile, resume: 'native-legacy' },
      progress, output: vi.fn(), grantScope: 'local'
    })
    expect(atStart.some((marker) => 'legacyRotomFrom' in marker)).toBe(false)
    const sessionMarkers = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
      .filter((marker) => marker.event === 'session')
    expect(sessionMarkers).toContainEqual({ event: 'session', externalSessionId: 'native-legacy', resumed: true })
    expect(sessionMarkers).toContainEqual({ event: 'session', externalSessionId: 'native-legacy', legacyRotomFrom })
    expect(sessionMarkers.filter((marker) => 'legacyRotomFrom' in marker)).toHaveLength(1)
  })

  it('does not carry the verified legacy profile onto a different session or one with no resumed binding', async () => {
    for (const scenario of [
      { resumeSessionId: 'native-legacy' as string | null, emitted: 'native-new' },
      { resumeSessionId: null, emitted: 'native-legacy' }
    ]) {
      const legacyRotomFrom = 'pi:0123456789abcdef'
      const rotomProfile = 'rotom:0123456789abcdef'
      const prepared = launch({ providerId: 'rotom', agentProfileId: rotomProfile })
      prepared.managedConversation.resumeSessionId = scenario.resumeSessionId
      prepared.managedConversation.legacyRotomFrom = legacyRotomFrom
      const progress = vi.fn()
      const startAppRun = vi.fn(async (input: StartInput) => {
        input.onSession?.(scenario.emitted)
        return { status: 'completed' as const, recording: 'committed' as const }
      })
      await createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
        runId: 'ledger-no-migration',
        routing: {
          ...routing, providerId: 'rotom', agentProfileId: rotomProfile,
          ...(scenario.resumeSessionId ? { resume: scenario.resumeSessionId } : {})
        },
        progress, output: vi.fn(), grantScope: 'local'
      })
      const sessionMarkers = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
        .filter((marker) => marker.event === 'session')
      expect(sessionMarkers).toContainEqual({ event: 'session', externalSessionId: scenario.emitted })
      expect(sessionMarkers.some((marker) => 'legacyRotomFrom' in marker)).toBe(false)
    }
  })

  it('announces the verified legacy profile once and never on a later session id', async () => {
    const legacyRotomFrom = 'pi:0123456789abcdef'
    const rotomProfile = 'rotom:0123456789abcdef'
    const prepared = launch({ providerId: 'rotom', agentProfileId: rotomProfile })
    prepared.managedConversation.resumeSessionId = 'native-legacy'
    prepared.managedConversation.legacyRotomFrom = legacyRotomFrom
    const progress = vi.fn()
    const startAppRun = vi.fn(async (input: StartInput) => {
      input.onStarted?.(input.runId)
      input.onSession?.('native-legacy')
      input.onSession?.('native-legacy')
      input.onSession?.('native-later')
      return { status: 'completed' as const, recording: 'committed' as const }
    })
    await createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
      runId: 'ledger-repeated-migration',
      routing: { ...routing, providerId: 'rotom', agentProfileId: rotomProfile, resume: 'native-legacy' },
      progress, output: vi.fn(), grantScope: 'local'
    })
    const sessionMarkers = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
      .filter((marker) => marker.event === 'session')
    expect(sessionMarkers).toEqual([
      { event: 'session', externalSessionId: 'native-legacy', resumed: true },
      { event: 'session', externalSessionId: 'native-legacy', legacyRotomFrom },
      { event: 'session', externalSessionId: 'native-legacy' },
      { event: 'session', externalSessionId: 'native-later' }
    ])
  })

  it('leaves native Pi and Rotom continuations without a legacy migration marker', async () => {
    for (const target of [
      { providerId: 'pi', agentProfileId: 'pi:default', resume: 'native-pi' },
      { providerId: 'rotom', agentProfileId: 'rotom:default', resume: 'native-rotom' }
    ] as const) {
      const prepared = launch({ providerId: target.providerId, agentProfileId: target.agentProfileId })
      prepared.managedConversation.resumeSessionId = target.resume
      const progress = vi.fn()
      const startAppRun = vi.fn(async (input: StartInput) => {
        input.onSession?.(target.resume)
        return { status: 'completed' as const, recording: 'committed' as const }
      })
      await createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })({
        runId: 'ledger-native',
        routing: {
          ...routing, providerId: target.providerId, agentProfileId: target.agentProfileId, resume: target.resume
        },
        progress, output: vi.fn(), grantScope: 'local'
      })
      const sessionMarkers = progress.mock.calls.map((call) => JSON.parse(call[0] as string))
        .filter((marker) => marker.event === 'session' && !marker.resumed)
      expect(sessionMarkers).toEqual([{ event: 'session', externalSessionId: target.resume }])
    }
  })

  it('fails before any Provider when the launch is gone, as after a daemon restart', async () => {
    const startAppRun = vi.fn()
    const start = createRemoteRunBinding({ startAppRun, managedLaunch: () => undefined })
    await expect(start({ runId: 'ledger-1', routing, progress: vi.fn(), output: vi.fn(), grantScope: 'local' }))
      .rejects.toThrow('conversation_start_unavailable')
    expect(startAppRun).not.toHaveBeenCalled()
    await expect(createRemoteRunBinding({ startAppRun })({ runId: 'ledger-2', routing, progress: vi.fn(), output: vi.fn() }))
      .rejects.toThrow('conversation_start_unavailable')
  })

  it('refuses a launch whose target differs from the recorded routing', async () => {
    const prepared = launch({ cwd: '/elsewhere' })
    const startAppRun = vi.fn()
    const start = createRemoteRunBinding({ startAppRun, managedLaunch: () => prepared })
    await expect(start({ runId: 'ledger-1', routing, progress: vi.fn(), output: vi.fn(), grantScope: 'local' }))
      .rejects.toThrow('conversation_start_mismatch')
    expect(startAppRun).not.toHaveBeenCalled()
    expect(prepared.failed).toHaveBeenCalledTimes(1)
  })

  it('settles the send from the error when the run never started, and only then', async () => {
    const refused = launch()
    const start = createRemoteRunBinding({ startAppRun: vi.fn(async () => { throw new Error('admission refused') }), managedLaunch: () => refused })
    await expect(start({ runId: 'ledger-1', routing, progress: vi.fn(), output: vi.fn(), grantScope: 'local' })).rejects.toThrow('admission refused')
    expect(refused.failed).toHaveBeenCalledWith(expect.objectContaining({ message: 'admission refused' }))

    // After the run started, its outcome belongs to the conversation's own settlement.
    const started = launch()
    const failingRun = createRemoteRunBinding({
      startAppRun: vi.fn(async (input: StartInput) => {
        input.onStarted?.(input.runId)
        return { status: 'failed' as const, recording: 'committed' as const, error: 'provider failed' }
      }),
      managedLaunch: () => started
    })
    await expect(failingRun({ runId: 'ledger-2', routing, progress: vi.fn(), output: vi.fn(), grantScope: 'local' })).rejects.toThrow('provider failed')
    expect(started.failed).not.toHaveBeenCalled()
  })
})
