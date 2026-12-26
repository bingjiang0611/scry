import { join } from 'node:path'
import { parseDisabledProviders, ProviderRegistry } from '../providers/registry'
import { ProviderCompatibilityStore } from '../provider-compatibility-manifest'
import { createBuiltInProviderAdapters } from '../providers'
import { createSmokeProviderAdapter, type SmokeFixtureProviderId } from '../providers/smoke'
import { sweepStalePrivateMcpConfigs } from '../providers/private-mcp-config'
import { ProviderSessionHost } from '../../host-runtime/provider-sessions/session-host'
import { providerResumesSession } from '../providers/session-capabilities'
import type { AntigravityProcessSession } from '../providers/antigravity-session'
import type { PiAgentProfile } from '../pi-agent-profiles'
import type { SessionLifecycleObserver } from '../providers/session-pool-policy'
import type { ProviderBackgroundLostRecord } from '../../host-runtime/provider-sessions/session-registry'
import { PiRunDiagnostics } from '../providers/pi-run-diagnostics'
import { isRotomLauncher } from '../providers/pi-runtime'
import { createPiProfileRuntime } from './pi-profiles'
import { isLegacyRotomReadProfile } from '../legacy-rotom-binding'

/** C1: what the Pi pool reports; the daemon records it next to the Antigravity sessions. */
export interface PiSessionObserver {
  onOpened?: (key: string, provider: 'pi' | 'rotom', at: number) => void
  onNativeSessionId?: (key: string, nativeSessionId: string) => void
  onReleased?: (key: string, reason: string, at: number, generation?: number, orchestrationKey?: string) => void
  onBackgroundLost?: (record: ProviderBackgroundLostRecord) => void
}

export function createProviderRuntime(deps: {
  /** C1: the daemon owns Provider session lifetime because only it can record the release reason. */
  providerSessions?: ProviderSessionHost<AntigravityProcessSession>
  /** C1: Pi reports its pool lifecycle here so open/release reasons are stored, not logged. */
  piSessions?: PiSessionObserver
  /** C1: Codex reports its app-server pool lifecycle for the same reason. */
  codexSessions?: SessionLifecycleObserver
  /** C1: OpenCode reports the same pool lifecycle. */
  openCodeSessions?: SessionLifecycleObserver
  /** C1: Qoder reports the same pool lifecycle. */
  qoderSessions?: SessionLifecycleObserver
  homeDir: string
  userDataDir: string
  appPath: string
  resourcesPath: string
  appVersion: string
  isPackaged: boolean
  listPiProfiles: () => Promise<PiAgentProfile[]>
  resolvePiProfile: (id: string) => Promise<PiAgentProfile | undefined>
  listRotomProfiles?: () => Promise<PiAgentProfile[]>
  resolveRotomProfile?: (id: string) => Promise<PiAgentProfile | undefined>
}) {
  const { homeDir, userDataDir, appPath, resourcesPath, appVersion, isPackaged, listPiProfiles, resolvePiProfile, listRotomProfiles, resolveRotomProfile } = deps
  // Crash recovery for private MCP config files (0600, same user only): an owner that died
  // mid-run never reached its cleanup. Off the startup path; only dead owners' files go.
  setTimeout(() => {
    sweepStalePrivateMcpConfigs().catch((error: NodeJS.ErrnoException) => {
      console.warn('[scry] private MCP config sweep failed:', error.code ?? 'unknown')
    })
  }, 5_000).unref()
  const piRunDiagnostics = new PiRunDiagnostics(join(userDataDir, 'pi-run-diagnostics.json'))
  // Two explicit gates. The App's packaged fixture keeps its original requirements; the
  // daemon is a plain Node process with no debug port, so an acceptance run asks for the
  // fixture by name instead, and only inside a daemon (SCRY_DAEMON_STATE_DIR is set by
  // daemonLaunchEnvironment alone). Neither gate can be reached by inheriting a normal
  // user environment.
  const smokeProviderEnabled = (process.env.SCRY_ELECTRON_SMOKE_PROVIDER === '1' &&
    process.env.ELECTRON_ENABLE_LOGGING === '1' &&
    process.argv.some((arg) => arg.startsWith('--remote-debugging-port='))) ||
    (process.env.SCRY_DAEMON_SMOKE_PROVIDER === '1' && process.env.SCRY_DAEMON_STATE_DIR !== undefined)
  // Side-chat checks exercise both products on the same RPC transport.
  const smokeProviderIds: SmokeFixtureProviderId[] = process.env.SCRY_ELECTRON_SMOKE_SIDE_CHAT === '1'
    ? ['claude', 'codex', 'qoder', 'opencode', 'pi', 'rotom']
    : process.env.SCRY_ELECTRON_SMOKE_CONVERSATIONS === '1' ? ['codex', 'claude', 'pi'] : ['codex']
  const smokeDetectedAgents = smokeProviderIds.map(id => ({
    id: id === 'pi' ? 'pi:0123456789abcdef' : id === 'rotom' ? 'rotom:default' : id,
    name: `${id === 'pi' ? 'Pi' : id === 'rotom' ? 'Rotom' : id} Smoke Fixture`, bin: id, path: process.execPath
  }))
  const providerSessions = deps.providerSessions ?? new ProviderSessionHost<AntigravityProcessSession>({
    provider: 'antigravity',
    resumable: providerResumesSession('antigravity')
  })
  const disabledProviders = parseDisabledProviders(process.env.SCRY_DISABLED_PROVIDERS)
  const builtInProviderAdapters = smokeProviderEnabled ? smokeProviderIds.map((id) => createSmokeProviderAdapter(id)) : createBuiltInProviderAdapters(
    homeDir,
    join(userDataDir, 'codex-home-v1'),
    join(userDataDir, 'provider-auth', 'opencode'),
    join(userDataDir, 'provider-state', 'opencode-v1'),
    {
      listProfiles: listPiProfiles, diagnostics: piRunDiagnostics,
      // A legacy Pi binding can still name Rotom. Apply the launcher's policy to every
      // executable facet while leaving the offline history and migration readers intact.
      resolveProfile: async (id) => {
        const profile = await resolvePiProfile(id)
        if (profile && disabledProviders.has('rotom') && isRotomLauncher(profile)) {
          throw new Error('Rotom 已通过 SCRY_DISABLED_PROVIDERS 禁用')
        }
        return profile
      },
      ...(listRotomProfiles ? { listRotomProfiles } : {}),
      ...(resolveRotomProfile ? { resolveRotomProfile } : {}),
      historyExtensionPath: join(isPackaged ? resourcesPath : join(appPath, 'resources'), 'scry-history', 'pi-history-reader.mjs'),
      bridgeExtensionPath: join(isPackaged ? resourcesPath : join(appPath, 'resources'), 'pi-bridge', 'pi-bridge.mjs'),
      ...(deps.piSessions ? { sessions: deps.piSessions } : {})
    },
    userDataDir,
    providerSessions,
    deps.codexSessions,
    deps.openCodeSessions,
    deps.qoderSessions
  )
  /**
   * 兼容性策略在进程内保持一份。远端地址只有用户/部署配置了才会访问；
   * 没配置就只用内置策略，不产生额外网络请求。拉取失败不影响 Provider 探测。
   */
  const providerCompatibility = new ProviderCompatibilityStore({
    scryVersion: appVersion,
    cachePath: join(userDataDir, 'provider-compatibility-v1.json'),
    ...(process.env.SCRY_PROVIDER_MANIFEST_URL?.trim()
      ? { remoteUrl: process.env.SCRY_PROVIDER_MANIFEST_URL.trim() }
      : {})
  })
  const providerRegistry = new ProviderRegistry(
    builtInProviderAdapters,
    {
      disabledProviders,
      runControlsEnabled: process.env.SCRY_RUN_CONTROLS?.trim() !== '0',
      compatibility: (providerId, version) => providerCompatibility.advisory(providerId, version),
      isLegacyRotomProfile: (agentProfileId) => {
        const profiles = createPiProfileRuntime({ userDataDir })
        return isLegacyRotomReadProfile(agentProfileId, async (id) => {
          const profile = await profiles.resolveLegacyRotomProfile(id)
          return profile ? { id: profile.id } : undefined
        })
      }
    }
  )

  return {
    builtInProviderAdapters,
    providerCompatibility,
    providerRegistry,
    providerSessions,
    piRunDiagnostics,
    smokeProviderEnabled,
    smokeDetectedAgents
  }
}
