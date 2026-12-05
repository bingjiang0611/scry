import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it } from 'vitest'
import { ContextAdmission } from '../context-admission'
import { registerConversationHandlers } from './conversation'

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

const cwd = '/tmp/scry-adopt-pending/workspace'
const profile = 'pi:0123456789abcdef'
const source = { providerId: 'pi' as const, agentProfileId: profile, cwd, externalSessionId: 'native-pending' }

function previewAdoption(options: { unsettled: boolean; catalog: boolean }) {
  const handlers = new Map<string, Handler>()
  const unexpected = (): never => { throw new Error('unexpected dependency') }
  registerConversationHandlers({
    handleTrusted: (channel, listener) => { handlers.set(channel, listener as Handler) },
    resolveKnownProjectDirectory: directory => directory,
    providerContextKey: (...identity) => JSON.stringify(identity),
    contextAdmission: new ContextAdmission(),
    getStartupManagedRecovery: async () => {},
    appSessionStore: () => ({
      load: () => options.catalog ? [{ sessionId: 'app-alias', externalSessionId: source.externalSessionId, providerId: source.providerId, agentProfileId: profile, cwd, preview: 'q', ts: 1 }] : []
    }) as never,
    conversationStore: () => ({ list: async () => [] }) as never,
    getRuns: () => ({
      unsettledStates: () => options.unsettled ? [{ runId: 'run-pending', providerId: source.providerId, agentProfileId: profile, cwd }] : []
    }) as never,
    providerRegistry: { continuationKey: unexpected },
    providerSessionKey: (...identity) => JSON.stringify(identity),
    assertLegacyConversationWriteAllowed: async () => {},
    rememberProject: unexpected,
    deletingSessions: new Set(),
    adoptingSessionKeys: new Set(),
    conversationService: unexpected,
    invalidateSessionHistoryLoad: unexpected,
    getWindow: () => null,
    deleteOneSession: unexpected,
    resolveSessionRunIds: unexpected,
    deleteConversationHistory: unexpected,
    appUserDataDir: '/tmp/scry-adopt-pending/user-data',
    dockBadge: { adopt: () => {} }
  })
  return handlers.get('conversation:previewAdoption')!({} as IpcMainInvokeEvent, source) as Promise<unknown>
}

/**
 * A run that is still executing owns its session before the App publishes the catalog row for
 * it. Adoption must name that state, because it is the state a caller can retry on; reporting
 * "not a registered App session" for a session the App just ran sends it to a dead end.
 */
describe('adopting a session whose run is still executing', () => {
  it('reports the executing run, not a missing catalog row', async () => {
    await expect(previewAdoption({ unsettled: true, catalog: false })).rejects.toThrow('源 Provider 仍在执行')
  })

  it('still rejects an unregistered session once no run is executing', async () => {
    await expect(previewAdoption({ unsettled: false, catalog: false })).rejects.toThrow('迁移源不属于已登记的 App 会话')
  })
})
