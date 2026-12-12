import { describe, expect, it, vi } from 'vitest'
import { createSessionCredentialRegistry } from './mcp/session-credential-registry'
import { setDaemonInjectionService, startDaemonInjectionService } from './mcp/injection-service'
import { createProcessSessionObserver } from './provider-session-recording'

/**
 * W32-B: a Provider session keeps one endpoint credential across turns, so the daemon must revoke it
 * when that session is released. This drives the real release observer, not the host directly.
 */
describe('Provider session release revokes the endpoint credential', () => {
  it('revokes on release and lets the next Provider session in the same session issue a fresh one', async () => {
    const credentials = createSessionCredentialRegistry({})
    const service = await startDaemonInjectionService({ view: () => undefined, log: () => {}, credentials })
    setDaemonInjectionService(service)
    try {
      const scope = {
        sessionKey: 'session-a',
        providerSessionKey: 'ps-a',
        providerId: 'qoder' as const,
        groups: ['history.read'] as const
      }
      const first = await service.ensure({ ...scope, groups: [...scope.groups] })
      expect(first).toBeDefined()
      const credential = first!.credential
      expect(credentials.peek(credential)).toBeDefined()

      // The real daemon entry: a process-session release carrying the live injection key.
      const observer = createProcessSessionObserver(() => undefined)
      observer.onReleased('pool-key', 'idle', Date.now(), 1, first!.releaseKey())
      await vi.waitFor(() => expect(credentials.peek(credential)).toBeUndefined())

      // Releasing one Provider session must not touch the next one opened in the same session.
      const second = await service.ensure({ ...scope, groups: [...scope.groups] })
      expect(second).toBeDefined()
      expect(second!.credential).not.toBe(credential)
      expect(credentials.peek(second!.credential)).toBeDefined()
      expect(credentials.peek(credential)).toBeUndefined()
    } finally {
      setDaemonInjectionService(undefined)
      await service.shutdown()
    }
  })
})
