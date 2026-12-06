import { expect, it } from 'vitest'
import { createBuiltInProviderAdapters } from './index'

/**
 * C1/C2: the dispatcher must not assume every Provider can take mid-turn input or swap a model
 * online. These declarations are the contract the runtime reads, so keep them explicit and honest.
 */
it('C1: every built-in Provider declares what it can do inside one live session', () => {
  const adapters = createBuiltInProviderAdapters('/tmp/scry-home', '/tmp/codex-home')
  expect(adapters.length).toBeGreaterThanOrEqual(4)
  for (const adapter of adapters) {
    const capabilities = adapter.sessionCapabilities
    expect(capabilities, `${adapter.id} 必须声明 sessionCapabilities`).toBeDefined()
    expect(typeof capabilities!.persistentProcess).toBe('boolean')
    expect(typeof capabilities!.nativeSteer).toBe('boolean')
    expect(typeof capabilities!.onlineModelSwitch).toBe('boolean')
    expect(typeof capabilities!.permissionModeInLaunchFlags).toBe('boolean')
    expect(typeof capabilities!.sessionPermissionRules, `${adapter.id} 必须声明会话规则能否跨进程`).toBe('boolean')
  }
})

it('C1: a Provider whose permission mode is a launch flag says so instead of claiming online switching', () => {
  const adapters = createBuiltInProviderAdapters('/tmp/scry-home', '/tmp/codex-home')
  const antigravity = adapters.find((adapter) => adapter.id === 'antigravity')
  if (antigravity) {
    expect(antigravity.sessionCapabilities).toMatchObject({
      persistentProcess: true,
      onlineModelSwitch: true,
      permissionModeInLaunchFlags: true
    })
  }
  const codex = adapters.find((adapter) => adapter.id === 'codex')
  expect(codex?.sessionCapabilities?.persistentProcess).toBe(true)
})

it('C2: native steer is declared only where a run really admits mid-turn input', async () => {
  const { PROVIDER_SESSION_CAPABILITIES } = await import('./session-capabilities')
  // The three that have a steer path today, and the three that do not. A Provider moving between these
  // groups must change its run, not just this table.
  expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, value.nativeSteer])))
    .toEqual({ claude: false, qoder: true, codex: true, opencode: false, pi: true, antigravity: false })
  // A kept process is a promise about a session nobody keeps: Claude turns each start a CLI until C1's
  // Claude session exists, so it says false. An online model switch is a separate promise — Codex keeps a
  // process but has to resume a thread for a new model, and Pi keeps one without switching in place.
  expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, value.persistentProcess])))
    .toEqual({ claude: false, qoder: true, codex: true, opencode: true, pi: true, antigravity: true })
  expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES).map(([id, value]) => [id, value.onlineModelSwitch])))
    .toEqual({ claude: false, qoder: true, codex: false, opencode: false, pi: false, antigravity: true })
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
