import { createCachedAsyncLoader } from '../provider-detection'
import { detectAgents, detectAgentsFast, PI_VERSION_PROBE_TIMEOUT_MS, probeCliVersion } from '../claude-locate'
import { canonicalizePiAgentPaths, createPiAgentProfileStore, piProfileForExecutable, profileProviderId, resolvePiLauncherExecutable, undetectedPiProfiles, type CatalogPiProfile, type PiAgentProductId, type PiAgentProfile } from '../pi-agent-profiles'
import { isPiAgentProfileId, isRotomAgentProfileId, providerIdForAgentId } from '../../shared/runtime'
import { piLauncherFingerprint, piRpcEnvironment, verifyRotomProfileSource } from '../providers/pi-runtime'

export async function probePiVersion(profile: PiAgentProfile) {
  const executable = await resolvePiLauncherExecutable(profile.executable)
  const resolved = { ...profile, executable }
  await piLauncherFingerprint(resolved)
  const probe = await probeCliVersion(executable, ['--version'], {
    env: await piRpcEnvironment(resolved),
    timeout: PI_VERSION_PROBE_TIMEOUT_MS
  })
  return { ...probe, path: executable }
}

export async function discoverPiVersion(profile: PiAgentProfile) {
  try {
    return await probePiVersion(profile)
  } catch (error) {
    return {
      path: profile.executable,
      health: {
        state: 'unavailable' as const,
        transport: 'CLI version probe',
        lastError: error instanceof Error ? error.message : '无法验证启动器',
        lastErrorAt: Date.now()
      }
    }
  }
}

export function createPiProfileRuntime(deps: { userDataDir: string }) {
  const piProfileStore = () => createPiAgentProfileStore(deps.userDataDir)
  const fullAgentDetection = createCachedAsyncLoader(() => detectAgents({ probePiVersion: discoverPiVersion }), { ttlMs: 60_000 })
  const detectInstalledAgents = () => fullAgentDetection.load()
  // Provider descriptors and runtime profile resolution only need executable identity. Do not turn
  // their frequent availability reads into version subprocesses for every installed Provider.
  const detectedProfilesFor = async (providerId: PiAgentProductId): Promise<PiAgentProfile[]> =>
    (await canonicalizePiAgentPaths(detectAgentsFast())).flatMap((agent) => {
      if (providerIdForAgentId(agent.id) !== providerId) return []
      try {
        const profile = piProfileForExecutable(agent.path, providerId)
        return [{ ...profile, id: agent.id, label: agent.name }]
      } catch {
        return []
      }
    })
  const detectedPiProfiles = () => detectedProfilesFor('pi')
  const detectedRotomProfiles = () => detectedProfilesFor('rotom')
  const storedProfiles = async (requestedId?: string) => {
    const entries = new Map<string, PiAgentProfile | null>()
    const suffix = requestedId?.split(':')[1]
    let registered: PiAgentProfile[]
    try {
      registered = piProfileStore().load()
    } catch {
      registered = []
    }
    for (const stored of registered) {
      if (suffix && stored.id !== `pi:${suffix}` && stored.id !== `rotom:${suffix}`) continue
      // An unreadable or ambiguous registration still occupies its ID. Never fill it from a legacy alias.
      const duplicate = entries.has(stored.id)
      entries.set(stored.id, null)
      const providerId = profileProviderId(stored)
      if (duplicate || providerId !== providerIdForAgentId(stored.id)) continue
      try {
        const current = piProfileForExecutable(stored.executable, providerId)
        if (current.id !== stored.id && stored.id !== 'rotom:default') continue
        entries.set(stored.id, {
          ...current, id: stored.id, label: stored.label,
          ...(stored.providerId ? { providerId: stored.providerId } : {})
        })
      } catch {
        continue
      }
    }
    const pi = new Map<string, PiAgentProfile>()
    const rotom = new Map<string, PiAgentProfile>()
    const legacy = new Map<string, PiAgentProfile>()
    const projectedFrom = new Map<string, string>()
    for (const profile of entries.values()) {
      if (!profile) continue
      if (profileProviderId(profile) === 'rotom') {
        rotom.set(profile.id, profile)
        continue
      }
      if (await verifyRotomProfileSource(profile)) {
        const id = profile.id.replace(/^pi:/, 'rotom:')
        const explicit = entries.get(id)
        if (explicit === null || (explicit && explicit.executable !== profile.executable)) continue
        const successor = explicit ?? { ...profile, id, providerId: 'rotom' as const }
        if (!explicit) projectedFrom.set(id, profile.id)
        rotom.set(id, successor)
        legacy.set(profile.id, successor)
      }
      pi.set(profile.id, profile)
    }
    return { pi, rotom, legacy, projectedFrom }
  }
  const selectablePi = ({ pi, legacy }: Awaited<ReturnType<typeof storedProfiles>>) =>
    [...pi.values()].filter((profile) => !legacy.has(profile.id))
  const storedAgentProfiles = async (): Promise<CatalogPiProfile[]> => {
    const profiles = await storedProfiles()
    return [...selectablePi(profiles), ...profiles.rotom.values()].map(profile => ({
      ...profile, registrationId: profiles.projectedFrom.get(profile.id) ?? profile.id
    }))
  }
  const storedRotomProfiles = async () => [...(await storedProfiles()).rotom.values()]
  const listPiProfiles = async (): Promise<PiAgentProfile[]> => {
    const detected = await detectedPiProfiles()
    return [...detected, ...undetectedPiProfiles(selectablePi(await storedProfiles()), detected)]
  }
  const listRotomProfiles = async (): Promise<PiAgentProfile[]> => {
    const detected = await detectedRotomProfiles()
    const candidates = [...detected, ...undetectedPiProfiles(await storedRotomProfiles(), detected)]
    const verified = await Promise.all(candidates.map(verifyRotomProfileSource))
    return candidates.filter((_, index) => verified[index])
  }
  const resolvePiProfile = async (id: string): Promise<PiAgentProfile | undefined> => {
    if (id === 'pi:default') return (await detectedPiProfiles()).find((profile) => profile.id === id)
    if (id === 'pi:rotom') {
      // Historical id stays a Pi identity, mapped only to a source-verified canonical Rotom launcher.
      const profile = (await detectedPiProfiles()).find((candidate) => candidate.id === 'pi:rotom') ?? (await detectedRotomProfiles())[0]
      if (!profile || !await verifyRotomProfileSource(profile)) return undefined
      return { ...profile, id: 'pi:rotom', label: 'Pi · Rotom', providerId: 'pi' }
    }
    return isPiAgentProfileId(id) ? (await storedProfiles(id)).pi.get(id) : undefined
  }
  const resolveRotomProfile = async (id: string): Promise<PiAgentProfile | undefined> => {
    if (!isRotomAgentProfileId(id)) return undefined
    const profile = id === 'rotom:default'
      ? (await detectedRotomProfiles()).find((candidate) => candidate.id === id)
      : (await storedProfiles(id)).rotom.get(id)
    return profile && await verifyRotomProfileSource(profile) ? profile : undefined
  }
  /**
   * Resolve a verified Rotom successor for a historical Pi profile id. Only the canonical
   * Rotom package proves a match; an executable name or directory never does.
   */
  const resolveLegacyRotomProfile = async (id: string): Promise<PiAgentProfile | undefined> => {
    if (id === 'pi:rotom') {
      const profile = (await detectedRotomProfiles()).find((candidate) => candidate.id === 'rotom:default')
        ?? (await storedProfiles('rotom:default')).rotom.get('rotom:default')
      if (!profile || !await verifyRotomProfileSource(profile)) return undefined
      return { ...profile, id: 'rotom:default' }
    }
    return isPiAgentProfileId(id) ? (await storedProfiles(id)).legacy.get(id) : undefined
  }

  const resolveDelegateProfile = async (provider: PiAgentProductId, id: string): Promise<PiAgentProfile | undefined> => {
    if (provider === 'rotom') return resolveRotomProfile(id)
    if (!isPiAgentProfileId(id)) return undefined
    const { pi, legacy } = await storedProfiles(id)
    return legacy.has(id) ? undefined : pi.get(id)
  }

  return {
    piProfileStore,
    resolveDelegateProfile,
    detectInstalledAgents,
    detectedPiProfiles,
    detectedRotomProfiles,
    storedAgentProfiles,
    storedRotomProfiles,
    listPiProfiles,
    listRotomProfiles,
    resolvePiProfile,
    resolveRotomProfile,
    resolveLegacyRotomProfile
  }
}
