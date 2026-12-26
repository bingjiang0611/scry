import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as agentDiscovery from './claude-locate'
import { createPiProfileRuntime, discoverPiVersion } from './bootstrap/pi-profiles'
import { addPiProfileFromLauncher, piProfileChannelHandlers } from './bootstrap/project-channels'
import { createProviderRuntime } from './bootstrap/provider-runtime'
import { composeProviderDetectionResults, fastProviderDetectionResults } from './provider-detection'
import { createRotomAdapter } from './providers/pi'
import { fixtureSource, withRotomFixture, writeRotomFixturePackage } from './providers/pi-test-fixture'
import { canonicalizePiAgentPaths, createPiAgentProfileStore, piProfileForExecutable, profileProviderId, registeredPiProfileId, resolvePiLauncherExecutable, undetectedPiProfiles } from './pi-agent-profiles'

describe('Pi Agent Profile store', () => {
  it('uses the canonical executable path as stable identity and persists profiles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-profile-'))
    try {
      const executable = join(dir, 'dev-agent')
      writeFileSync(executable, '#!/bin/sh\nexit 0\n')
      chmodSync(executable, 0o755)
      const profile = piProfileForExecutable(executable)
      const store = createPiAgentProfileStore(dir)

      expect(profile).toMatchObject({ id: expect.stringMatching(/^pi:[a-f0-9]{16}$/), label: 'Pi · dev-agent' })
      expect(store.add(profile)).toEqual(profile)
      expect(store.resolve(profile.id)).toEqual(profile)

      store.add({ ...profile, label: 'Dev Agent' })
      expect(store.load()).toEqual([{ ...profile, label: 'Dev Agent' }])
      store.remove(profile.id)
      expect(store.load()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps Rotom profiles separate from Pi profiles for the same launcher', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-rotom-profile-'))
    try {
      const executable = join(dir, 'rotom')
      writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const pi = piProfileForExecutable(executable)
      const rotom = piProfileForExecutable(executable, 'rotom')
      expect(rotom).toMatchObject({ id: expect.stringMatching(/^rotom:[a-f0-9]{16}$/), label: 'Rotom', providerId: 'rotom' })
      expect(rotom.id).not.toBe(pi.id)
      expect(profileProviderId(pi)).toBe('pi')
      expect(profileProviderId(rotom)).toBe('rotom')
      const store = createPiAgentProfileStore(dir)
      store.add(rotom)
      expect(store.resolve(rotom.id)).toEqual(rotom)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a non-executable launcher', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-profile-'))
    try {
      const executable = join(dir, 'not-executable')
      writeFileSync(executable, 'nope')
      expect(() => piProfileForExecutable(executable)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Pi profile discovery identity', () => {
  it('blocks disabled Rotom through legacy Pi execution aliases while keeping history and plain Pi available', async () => {
    await withRotomFixture(async (successor, dir) => {
      vi.stubEnv('SCRY_DISABLED_PROVIDERS', 'rotom')
      const plain = join(dir, 'pi')
      writeFileSync(plain, fixtureSource, { mode: 0o755 })
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([
        { id: 'pi:default', name: 'Pi', bin: 'pi', path: plain },
        { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: successor.executable }
      ])
      const profiles = createPiProfileRuntime({ userDataDir: dir })
      const legacy = profiles.piProfileStore().add(piProfileForExecutable(successor.executable))
      const runtime = createProviderRuntime({
        ...profiles, homeDir: dir, userDataDir: dir, appPath: dir, resourcesPath: dir, appVersion: '1.0.0', isPackaged: false
      })
      const registry = runtime.providerRegistry
      try {
        expect(registry.isDisabled('rotom')).toBe(true)
        for (const agentProfileId of ['pi:rotom', legacy.id]) {
          expect(await profiles.resolveLegacyRotomProfile(agentProfileId)).toMatchObject({ providerId: 'rotom' })
          const controls = await registry.runControls({ providerId: 'pi', agentProfileId, cwd: dir })
          expect.soft(controls.data).toBeNull()
          expect.soft(controls.reason).toContain('SCRY_DISABLED_PROVIDERS')
          const run = registry.run('pi', {
            runId: `disabled-${agentProfileId}`, prompt: 'fixture only', cwd: dir,
            agentProfileId, attachments: [], permissionMode: 'full_access', emit: vi.fn()
          })
          await expect.soft(run.promise).rejects.toThrow('SCRY_DISABLED_PROVIDERS')
        }
        expect.soft(existsSync(join(dir, 'fixture-starts'))).toBe(false)
        const controls = await registry.runControls({ providerId: 'pi', agentProfileId: 'pi:default', cwd: dir })
        expect(controls.state).toBe('ready')
        expect(existsSync(join(dir, 'fixture-starts'))).toBe(true)
      } finally {
        discovery.mockRestore()
        vi.unstubAllEnvs()
        await registry.dispose()
      }
    })
  })

  it('removes only the selected registration even when a Rotom launcher also has an older Pi owner', async () => {
    await withRotomFixture(async (rotom, dir) => {
      const runtime = createPiProfileRuntime({ userDataDir: dir })
      const store = runtime.piProfileStore()
      const plain = join(dir, 'pi')
      writeFileSync(plain, fixtureSource, { mode: 0o755 })
      const unrelated = store.add(piProfileForExecutable(plain))
      const legacy = store.add({ ...piProfileForExecutable(rotom.executable), label: 'Old Rotom' })
      const explicit = store.add({ ...rotom, label: 'Registered Rotom' })
      const invalidated = vi.fn()
      const remove = piProfileChannelHandlers({
        piProfileStore: runtime.piProfileStore, invalidateRemoteProviderMetadata: invalidated
      })['agent:removePiProfile']
      const detected = [{ id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: rotom.executable }]
      const adapter = createRotomAdapter({ listProfiles: async () => [rotom], resolveProfile: runtime.resolveRotomProfile })
      const inventory = async (registrationId: string, name: string) => {
        const profiles = await createPiProfileRuntime({ userDataDir: dir }).storedAgentProfiles()
        const fast = fastProviderDetectionResults(detected, profiles)
        const full = await composeProviderDetectionResults({
          detected, storedPiProfiles: profiles, descriptors: [await adapter.describe()],
          probeStoredPiProfile: async () => ({ health: { state: 'ready', transport: 'fixture' } })
        })
        for (const rows of [fast, full]) {
          expect.soft(rows.find((row) => row.id === rotom.id)).toMatchObject({
            name, agentProfileId: rotom.id, registrationId
          })
          expect(rows.find((row) => row.id === 'rotom:default')).not.toHaveProperty('registrationId')
        }
      }
      try {
        await inventory(explicit.id, explicit.label)
        expect(store.load()).toEqual([explicit, legacy, unrelated])
        expect(remove(explicit.id)).toBe(true)
        await inventory(legacy.id, legacy.label)
        expect.soft(() => remove(rotom.id)).toThrow()
        expect(store.load()).toEqual([legacy, unrelated])
        expect(remove(legacy.id)).toBe(true)
        expect(store.load()).toEqual([unrelated])
        expect(await runtime.resolveRotomProfile(rotom.id)).toBeUndefined()
        expect(existsSync(rotom.executable)).toBe(true)
        expect(invalidated).toHaveBeenCalledWith('rotom')
      } finally {
        await adapter.dispose?.()
      }
    })
  })

  it('keeps the verified custom Rotom distinct from PATH and prefers an explicit same-source registration', async () => {
    await withRotomFixture(async (successor, dir) => {
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([
        { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: successor.executable }
      ])
      try {
        const runtime = createPiProfileRuntime({ userDataDir: dir })
        const store = runtime.piProfileStore()
        const legacy = store.add({ ...piProfileForExecutable(successor.executable), label: 'My workspace' })
        expect(await runtime.resolvePiProfile(legacy.id)).toEqual(legacy)
        expect(await runtime.resolveDelegateProfile('pi', legacy.id)).toBeUndefined()
        expect(await runtime.resolveDelegateProfile('rotom', successor.id)).toEqual({ ...successor, label: legacy.label })
        expect(await runtime.resolveRotomProfile(successor.id)).toEqual({ ...successor, label: legacy.label })
        expect((await runtime.listRotomProfiles()).map((profile) => profile.id)).toEqual(['rotom:default', successor.id])
        const explicit = store.add({ ...successor, label: 'Updated' })
        expect((await runtime.listRotomProfiles()).filter((profile) => profile.id === successor.id)).toEqual([explicit])
        expect(await runtime.resolveRotomProfile(successor.id)).toEqual(explicit)
        expect((await runtime.resolveLegacyRotomProfile(legacy.id))?.id).toBe(successor.id)
      } finally {
        discovery.mockRestore()
      }
    })
  })

  it('rejects unverified, mismatched and colliding legacy custom identities without rewriting the index', async () => {
    await withRotomFixture(async (successor, dir) => {
      const runtime = createPiProfileRuntime({ userDataDir: dir })
      const legacy = piProfileForExecutable(successor.executable)
      const other = writeRotomFixturePackage(join(dir, 'other'))
      writeFileSync(other, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const plain = join(dir, 'rotom')
      writeFileSync(plain, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const unverified = piProfileForExecutable(plain)
      runtime.piProfileStore().add(unverified)
      expect(await runtime.resolveRotomProfile(piProfileForExecutable(plain, 'rotom').id)).toBeUndefined()
      for (const profiles of [
        [{ ...legacy, executable: other }],
        [legacy, { ...legacy, executable: other }],
        [legacy, { ...successor, executable: other }],
        [legacy, { ...successor, executable: join(dir, 'gone') }]
      ]) {
        writeFileSync(join(dir, 'pi-agent-profiles.json'), JSON.stringify(profiles))
        expect.soft(await runtime.resolveRotomProfile(successor.id)).toBeUndefined()
        expect.soft(await runtime.resolveLegacyRotomProfile(legacy.id)).toBeUndefined()
        expect(runtime.piProfileStore().load()).toEqual(profiles)
      }
    })
  })

  it('registers the picked Rotom product after its version and RPC handshake and resolves it after reopening', async () => {
    await withRotomFixture(async (profile, cwd) => {
      const rpc = join(cwd, 'runtime', 'fixture.cjs')
      writeFileSync(rpc, fixtureSource)
      writeFileSync(profile.executable, `#!/bin/sh\nif [ "$1" = --version ]; then echo 0.6.0; exit 0; fi\nexec node '${rpc}' "$@"\n`)
      const alias = join(cwd, 'my-agent')
      symlinkSync(profile.executable, alias)
      const runtime = createPiProfileRuntime({ userDataDir: cwd })
      const adapter = createRotomAdapter({
        listProfiles: async () => runtime.storedRotomProfiles(), resolveProfile: runtime.resolveRotomProfile
      })
      const invalidate = vi.fn()
      try {
        const agent = await addPiProfileFromLauncher({
          piProfileStore: runtime.piProfileStore,
          providerRegistry: { describe: async () => [await adapter.describe()] },
          invalidateRemoteProviderMetadata: invalidate
        }, alias, cwd)
        expect(agent).toMatchObject({ id: profile.id, registrationId: profile.id, path: profile.executable, version: '0.6.0', health: { state: 'ready' } })
        expect(readFileSync(join(cwd, 'fixture-commands'), 'utf8')).toContain('get_available_models')
        expect(invalidate).toHaveBeenCalledWith('rotom')
        const reopened = createPiProfileRuntime({ userDataDir: cwd })
        expect(await reopened.resolveRotomProfile(agent.id)).toEqual(profile)
        expect(await reopened.resolvePiProfile(agent.id)).toBeUndefined()
      } finally {
        await adapter.dispose?.()
      }
    })
  })

  it('isolates a failed Rotom version check and probes only the canonical product after repair', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-rotom-detect-'))
    const marker = join(dir, 'executed')
    const executable = join(dir, 'rotom')
    const shell = vi.spyOn(agentDiscovery, 'shellEnv').mockReturnValue({
      HOME: dir, PATH: dir, ROTOM_NODE: process.execPath, PI_AGENT_NODE: process.execPath
    })
    try {
      vi.stubEnv('HOME', dir)
      vi.stubEnv('PATH', dir)
      for (const name of ['claude', 'codex', 'qodercli', 'opencode', 'agy', 'pi']) {
        const path = join(dir, name)
        writeFileSync(path, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 })
        vi.stubEnv(`SCRY_${name.toUpperCase()}_PATH`, path)
      }
      writeFileSync(executable, `#!/bin/sh\necho started > '${marker}'\n`, { mode: 0o755 })
      const detect = () => createPiProfileRuntime({ userDataDir: dir }).detectInstalledAgents()
      const agents = await detect()
      expect(agents.find((agent) => agent.id === 'pi:default')).toMatchObject({ version: '1.2.3', health: { state: 'ready' } })
      expect(agents.find((agent) => agent.id === 'rotom:default')).toMatchObject({
        health: { state: 'unavailable', lastError: expect.stringContaining('Rotom launcher') }
      })
      expect(existsSync(marker)).toBe(false)
      const product = writeRotomFixturePackage(join(dir, 'product'))
      writeFileSync(product, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho 0.6.0\n', { mode: 0o755 })
      rmSync(executable)
      symlinkSync(product, executable)
      expect((await detect()).find((agent) => agent.id === 'rotom:default')).toMatchObject({
        version: '0.6.0', path: realpathSync(product), health: { state: 'ready' }
      })
    } finally {
      shell.mockRestore()
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['rotom', 'rotom-launcher'])('never executes an unverified %s while adding or resolving profiles', async (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-rotom-profile-source-'))
    const executable = join(dir, name)
    const marker = join(dir, 'started')
    const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([
      { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: executable }
    ])
    const shell = vi.spyOn(agentDiscovery, 'shellEnv').mockReturnValue({ HOME: dir, ROTOM_NODE: process.execPath })
    try {
      writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 })
      const runtime = createPiProfileRuntime({ userDataDir: dir })
      const invalidate = vi.fn()
      await expect.soft(addPiProfileFromLauncher({
        piProfileStore: runtime.piProfileStore,
        providerRegistry: { describe: async () => [] },
        invalidateRemoteProviderMetadata: invalidate
      }, executable, dir)).rejects.toThrow('Rotom launcher')
      expect.soft(existsSync(marker)).toBe(false)
      expect(runtime.piProfileStore().load()).toEqual([])
      expect(invalidate).not.toHaveBeenCalled()
      const stored = runtime.piProfileStore().add(piProfileForExecutable(executable, 'rotom'))
      await expect(discoverPiVersion(stored)).resolves.toMatchObject({ health: { state: 'unavailable' } })
      expect(existsSync(marker)).toBe(false)
      expect.soft(await runtime.resolveRotomProfile('rotom:default')).toBeUndefined()
      expect.soft(await runtime.resolveRotomProfile(stored.id)).toBeUndefined()
      expect(await runtime.listRotomProfiles()).toEqual([])
      expect(runtime.piProfileStore().load()).toEqual([stored])
    } finally {
      discovery.mockRestore()
      shell.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['pi', 'rotom'])('resolves the mise %s shim before canonicalizing or launching RPC', async (command) => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-mise space-'))
    try {
      const mise = join(dir, 'mise')
      const shim = join(dir, command)
      const installed = command === 'rotom' ? writeRotomFixturePackage(join(dir, 'installed package')) : join(dir, 'installed launcher')
      const log = join(dir, 'mise-argv.json')
      writeFileSync(installed, '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = --mode ] && [ "$2" = rpc ] || exit 9\nprintf "rpc-ready"\n', { mode: 0o755 })
      writeFileSync(mise, `#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = which ] && [ "$2" = ${command} ] || exit 2\nprintf '%s' "$PWD" > '${log}'\nprintf '%s\\n' '${installed}'\n`, { mode: 0o755 })
      symlinkSync(mise, shim)
      const agent = { id: command === 'pi' ? 'pi:default' : 'rotom:default', name: command, bin: command, path: shim }
      const [detected] = await canonicalizePiAgentPaths([agent])
      expect(detected).toEqual({ ...agent, path: realpathSync(installed) })
      expect(readFileSync(log, 'utf8')).toBe(realpathSync(homedir()))
      // The file-picker path must resolve to the same profile identity as discovery.
      const profile = piProfileForExecutable(await resolvePiLauncherExecutable(shim), command === 'rotom' ? 'rotom' : 'pi')
      expect(profile.executable).toBe(detected.path)
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([agent])
      try {
        const runtime = createPiProfileRuntime({ userDataDir: dir })
        const resolved = command === 'rotom' ? await runtime.resolveRotomProfile(agent.id) : await runtime.resolvePiProfile(agent.id)
        expect(resolved).toMatchObject({ id: agent.id, executable: profile.executable })
        const listed = command === 'rotom' ? await runtime.listRotomProfiles() : await runtime.listPiProfiles()
        expect(listed).toEqual([expect.objectContaining({ id: agent.id, executable: profile.executable })])
      } finally {
        discovery.mockRestore()
      }
      const result = await promisify(execFile)(profile.executable, ['--mode', 'rpc'])
      expect(result.stdout).toBe('rpc-ready')
      expect(() => piProfileForExecutable(shim)).toThrow('mise')
      expect(() => piProfileForExecutable(mise)).toThrow('mise')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('discovers Rotom as its own Provider independently of Pi', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-rotom-discovery-'))
    try {
      const executable = writeRotomFixturePackage(join(dir, 'product'))
      const piExecutable = join(dir, 'pi')
      writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      writeFileSync(piExecutable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const canonical = realpathSync(executable)
      const piCanonical = realpathSync(piExecutable)
      const agents = [
        { id: 'pi:default', name: 'Pi', bin: 'pi', path: piExecutable },
        { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: executable }
      ]
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue(agents)
      try {
        const runtime = createPiProfileRuntime({ userDataDir: dir })
        expect(await runtime.listPiProfiles()).toEqual([
          expect.objectContaining({ id: 'pi:default', executable: piCanonical })
        ])
        expect(await runtime.resolvePiProfile('pi:default')).toMatchObject({ id: 'pi:default', executable: piCanonical })
        expect(await runtime.listRotomProfiles()).toEqual([
          expect.objectContaining({ id: 'rotom:default', label: 'Rotom', executable: canonical, providerId: 'rotom' })
        ])
        expect(await runtime.resolveRotomProfile('rotom:default')).toMatchObject({ id: 'rotom:default', executable: canonical })
        const stored = runtime.piProfileStore().add(piProfileForExecutable(executable, 'rotom'))
        expect(await runtime.resolveRotomProfile(stored.id)).toMatchObject(stored)
        rmSync(join(dir, 'product', 'runtime'), { recursive: true })
        expect(await runtime.resolvePiProfile('pi:rotom')).toBeUndefined()
        expect(await runtime.resolveLegacyRotomProfile('pi:rotom')).toBeUndefined()
        expect(await runtime.resolveRotomProfile('rotom:default')).toBeUndefined()
        expect(await runtime.resolveRotomProfile(stored.id)).toBeUndefined()
      } finally {
        discovery.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps the historical pi:rotom id only to a verified Rotom package', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-rotom-verified-'))
    try {
      const executable = writeRotomFixturePackage(join(dir, 'rotom-pkg'))
      writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const canonical = realpathSync(executable)
      const agent = { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: executable }
      const discovery = vi.spyOn(agentDiscovery, 'detectAgentsFast').mockReturnValue([agent])
      try {
        const runtime = createPiProfileRuntime({ userDataDir: dir })
        expect(await runtime.resolvePiProfile('pi:rotom')).toMatchObject({
          id: 'pi:rotom', label: 'Pi · Rotom', executable: canonical, providerId: 'pi'
        })
        expect(await runtime.resolveLegacyRotomProfile('pi:rotom')).toMatchObject({
          id: 'rotom:default', executable: canonical, providerId: 'rotom'
        })
      } finally {
        discovery.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not launch mise when shim resolution fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-mise-failed-'))
    try {
      const mise = join(dir, 'mise')
      const shim = join(dir, 'rotom')
      writeFileSync(mise, '#!/bin/sh\necho "not installed" >&2\nexit 1\n', { mode: 0o755 })
      symlinkSync(mise, shim)
      await expect(resolvePiLauncherExecutable(shim)).rejects.toThrow('not installed')
      const agent = { id: 'pi:rotom', name: 'Rotom', bin: 'rotom', path: shim }
      expect(await canonicalizePiAgentPaths([agent])).toEqual([agent])
      expect(() => piProfileForExecutable(shim)).toThrow('mise')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('canonicalizes Pi launchers without losing built-in or saved history IDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-alias-'))
    try {
      const executable = join(dir, 'default.sh')
      const launcher = join(dir, 'rotom')
      writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      symlinkSync(executable, launcher)
      const store = createPiAgentProfileStore(dir)
      const saved = store.add(piProfileForExecutable(launcher))
      const detected = { id: 'pi:rotom', name: 'Rotom', bin: 'rotom', path: launcher }
      const claude = { id: 'claude', name: 'Claude', bin: 'claude', path: launcher }
      const agents = await canonicalizePiAgentPaths([detected, claude])

      expect(agents[0]).toEqual({ ...detected, path: realpathSync(executable) })
      expect(agents[0].path).toBe(saved.executable)
      expect(agents[1]).toBe(claude)
      expect(undetectedPiProfiles(store.load(), agents)).toEqual([saved])
      expect(store.resolve(saved.id)).toEqual(saved)
      expect(detected.path).toBe(launcher)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves discovery evidence when a launcher disappears before canonicalization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-missing-'))
    try {
      const agent = { id: 'pi:rotom', name: 'Rotom', bin: 'rotom', path: join(dir, 'missing') }
      expect(await canonicalizePiAgentPaths([agent])).toEqual([agent])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retains a saved historical profile when Rotom is detected under its built-in ID', () => {
    const saved = { id: 'pi:564f7a994e4e34da', label: 'Pi · Rotom', executable: '/bin/rotom' }
    expect(undetectedPiProfiles([saved], [{ id: 'pi:rotom' }])).toEqual([saved])
    expect(undetectedPiProfiles([saved], [{ id: saved.id }])).toEqual([])
  })

  // 回归：Pi · Rotom 的历史 id 不是已登记的 Agent Profile；只有同一 canonical 启动器才映射。
  it('resolves the registered profile of a legacy Pi id by exact canonical launcher', () => {
    const saved = { id: 'pi:0123456789abcdef', label: 'Pi · rotom', executable: '/bin/rotom' }
    expect(registeredPiProfileId({ id: 'pi:rotom', path: '/bin/rotom' }, [saved])).toBe(saved.id)
    expect(registeredPiProfileId({ id: 'pi:rotom', path: '/bin/other' }, [saved])).toBeUndefined()
    expect(registeredPiProfileId({ id: 'pi:rotom', path: '/bin/rotom' }, [])).toBeUndefined()
    // 已经登记的 id 就是它自己的 Profile，即使存储条目已不可读。
    expect(registeredPiProfileId({ id: saved.id, path: '/bin/gone' }, [])).toBe(saved.id)
    // 同一启动器上的两个 Profile 有歧义，不选其中一个。
    expect(registeredPiProfileId({ id: 'pi:rotom', path: '/bin/rotom' },
      [saved, { id: 'pi:fedcba9876543210', label: 'Pi · copy', executable: '/bin/rotom' }])).toBeUndefined()
  })
})
