import { expect, it } from 'vitest'
import { createBuiltInProviderAdapters } from './index'

/**
 * C1/C2/G4/G5: the dispatcher must not assume every Provider can take mid-turn input, resume a
 * released session, or wake a run from background work. These declarations are the contract every
 * production branch reads, so they stay explicit and honest.
 */
it('C1: every built-in Provider declares what it can do inside one live session', () => {
  const adapters = createBuiltInProviderAdapters('/tmp/scry-home', '/tmp/codex-home')
  expect(adapters.length).toBeGreaterThanOrEqual(4)
  for (const adapter of adapters) {
    const capabilities = adapter.sessionCapabilities
    expect(capabilities, `${adapter.id} 必须声明 sessionCapabilities`).toBeDefined()
    expect(typeof capabilities!.persistentProcess).toBe('boolean')
    expect(typeof capabilities!.nativeSteer).toBe('boolean')
    expect(typeof capabilities!.nativeResume).toBe('boolean')
    expect(typeof capabilities!.sessionPermissionRules, `${adapter.id} 必须声明会话规则能否跨进程`).toBe('boolean')
    expect(['native', 'none']).toContain(capabilities!.backgroundWork)
    expect(typeof capabilities!.backgroundWake).toBe('boolean')
  }
})

// G5: a Provider that has background work Scry tracks must say whether it wakes the run; one that has
// none says so, instead of the notice code guessing from a provider id.
it('G5: background work and its wake path are declared per Provider', async () => {
  const { PROVIDER_SESSION_CAPABILITIES } = await import('./session-capabilities')
  const declared = Object.fromEntries(
    Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, [value.backgroundWork, value.backgroundWake]])
  )
  expect(declared).toEqual({
    claude: ['native', false],
    qoder: ['native', true],
    codex: ['none', false],
    opencode: ['none', false],
    pi: ['native', true],
    antigravity: ['none', false]
  })
})

it('C2: native steer is declared only where a run really admits mid-turn input', async () => {
  const { PROVIDER_SESSION_CAPABILITIES } = await import('./session-capabilities')
  // The three that have a steer path today, and the three that do not. A Provider moving between these
  // groups must change its run, not just this table.
  expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, value.nativeSteer])))
    .toEqual({ claude: false, qoder: true, codex: true, opencode: false, pi: true, antigravity: false })
  // A kept process is a promise about a session nobody keeps: Claude turns each start a CLI until its
  // session exists, so it says false.
  expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, value.persistentProcess])))
    .toEqual({ claude: false, qoder: true, codex: true, opencode: true, pi: true, antigravity: true })
})

// G4: the idle window is the short one only where releasing the process keeps the conversation.
it('G4: every Provider says whether a released session can be resumed', async () => {
  const { providerResumesSession } = await import('./session-capabilities')
  // Scry reaches every Provider's conversation through its own native session id after a release.
  for (const providerId of ['claude', 'qoder', 'codex', 'opencode', 'pi', 'antigravity']) {
    expect(providerResumesSession(providerId), providerId).toBe(true)
  }
  expect(providerResumesSession('unknown_provider')).toBe(false)
})

// A2: the App only offers "本次会话允许" where the rule can be re-sent after the Provider process is
// recreated. Declaring it here is what hides the choice everywhere else.
it('A2: session-scoped permission rules are declared only where Scry can re-send them', async () => {
  const { providerKeepsSessionRules } = await import('./session-capabilities')
  expect(providerKeepsSessionRules('claude')).toBe(true)
  expect(providerKeepsSessionRules('qoder')).toBe(true)
  for (const providerId of ['codex', 'opencode', 'pi', 'antigravity']) {
    expect(providerKeepsSessionRules(providerId), providerId).toBe(false)
  }
})