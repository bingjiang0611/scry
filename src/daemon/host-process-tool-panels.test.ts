import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import { cryptoProvider } from '@peculiar/x509'
import { createRecentFoldersStore } from '../main/app-store'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import { ProviderOperationGate, providerOperationKey } from '../main/provider-operation-gate'
import type { ProviderId } from '../shared/provider'
import { createDaemonHostProcess } from './host-process'
import { createDaemonToolPanels } from './tool-panels'
import { MemoryOutputStore, cleanupTempDirs, tempDir } from './host-process.fixtures'

cryptoProvider.set(webcrypto as unknown as Parameters<typeof cryptoProvider.set>[0])

afterEach(cleanupTempDirs)

describe('daemon host tool panels', () => {
  it('serves real analytics, LLM performance and MCP trust projections from createHostRuntime', async () => {
    const root = tempDir()
    const userDataDir = join(root, 'userData')
    mkdirSync(join(root, 'workspace'), { recursive: true, mode: 0o700 })
    const workspace = realpathSync(join(root, 'workspace'))
    mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
    createRecentFoldersStore(userDataDir).push(workspace)
    writeFileSync(join(workspace, '.codex', 'config.toml'), [
      '[mcp_servers.scry_tool_panel_fixture]',
      'command = "/bin/echo"',
      'args = ["fixture"]',
      '[mcp_servers.scry_tool_panel_fixture.env]',
      'SCRY_FIXTURE_SECRET = "do-not-leak"'
    ].join('\n') + '\n')

    const saved = {
      relay: process.env.SCRY_REMOTE_RELAY_ENABLED,
      host: process.env.SCRY_REMOTE_HOST,
      smoke: process.env.SCRY_ELECTRON_SMOKE_PROVIDER,
      daemonSmoke: process.env.SCRY_DAEMON_SMOKE_PROVIDER
    }
    process.env.SCRY_REMOTE_RELAY_ENABLED = '0'
    process.env.SCRY_REMOTE_HOST = '0'
    delete process.env.SCRY_ELECTRON_SMOKE_PROVIDER
    delete process.env.SCRY_DAEMON_SMOKE_PROVIDER
    let host: Awaited<ReturnType<typeof createDaemonHostProcess>> | undefined
    try {
      host = await createDaemonHostProcess({
        userDataDir,
        daemonStateDirectory: join(userDataDir, 'daemon'),
        appPath: process.cwd(),
        resourcesPath: join(process.cwd(), 'resources'),
        appVersion: 'test',
        isPackaged: false,
        gatewayLabel: 'Mac1',
        createOutputStore: () => new MemoryOutputStore(),
        log: () => undefined
      })

      const id = await generateDesktopDeviceIdentity()
      const { pairingId, secret } = await host.service.authority.begin()
      await host.service.authority.prove(
        { pairingId, secret, csrPEM: id.csrPEM, deviceLabel: 'iPhone tool panel' },
        id.publicKeySHA256
      )
      const grant = await host.service.authority.confirmLocal(pairingId, id.publicKeySHA256)
      const controller = host.service.controller

      const analytics = await controller.readToolPanel(grant.certificateSHA256, { kind: 'analytics', rangeDays: 7 })
      expect(analytics.kind).toBe('analytics')
      expect(analytics.unavailable).toBeUndefined()
      expect(analytics.analytics?.rangeDays).toBe(7)
      expect(['ready', 'unavailable', 'query_error']).toContain(analytics.analytics?.status)

      const llm = await controller.readToolPanel(grant.certificateSHA256, { kind: 'llmPerformance' })
      expect(llm.kind).toBe('llmPerformance')
      expect(llm.unavailable).toBeUndefined()
      expect(llm.llm?.history.rows).toEqual([])
      expect(llm.llm?.running.models).toEqual([])

      const mcp = await controller.readToolPanel(grant.certificateSHA256, { kind: 'mcpTrust', providerId: 'codex' })
      expect(mcp.kind).toBe('mcpTrust')
      expect(mcp.unavailable).toBeUndefined()
      expect(mcp.mcp?.providerId).toBe('codex')
      expect(mcp.mcp?.configured.some((entry) => entry.name === 'scry_tool_panel_fixture')).toBe(true)
      expect(mcp.mcp?.scan ?? mcp.mcp?.scanUnavailable).toBeDefined()
      // Paths, environment key names, secret values and hashes never leave the Mac.
      const serialized = JSON.stringify(mcp)
      expect(serialized).not.toContain(workspace)
      expect(serialized).not.toContain('SCRY_FIXTURE_SECRET')
      expect(serialized).not.toContain('do-not-leak')
      expect(serialized).not.toContain('/bin/echo')
      expect(serialized).not.toContain('sourcePath')
      expect(serialized).not.toContain('evidence')

      const unknown = await controller.readToolPanel(grant.certificateSHA256, { kind: 'mcpTrust', providerId: 'missing' })
      expect(unknown.kind).toBe('mcpTrust')
      expect(unknown.unavailable).toBe('该 Provider 未在本机注册')
    } finally {
      await host?.dispose()
      for (const [key, value] of Object.entries({
        SCRY_REMOTE_RELAY_ENABLED: saved.relay,
        SCRY_REMOTE_HOST: saved.host,
        SCRY_ELECTRON_SMOKE_PROVIDER: saved.smoke,
        SCRY_DAEMON_SMOKE_PROVIDER: saved.daemonSmoke
      })) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 30_000)
})

describe('daemon tool panel MCP operation lock', () => {
  it.each(['pi', 'rotom'] as const)('fences %s reads only against that product and its profiles', async (providerId) => {
    const profile = providerId === 'pi' ? 'pi:rotom' : 'rotom:fedcba9876543210'
    const other = providerId === 'pi' ? 'rotom' : 'pi'
    const gate = new ProviderOperationGate()
    const withProviderOperation = async <T>(
      providerId: ProviderId,
      operation: () => T | Promise<T>,
      agentProfileId?: string
    ): Promise<T> => {
      const lease = gate.acquireOperation(providerOperationKey(providerId, agentProfileId))
      if (!lease.ok) throw new Error('当前 Provider 正在认证 MCP，请等待认证完成或超时后重试')
      try {
        return await operation()
      } finally {
        lease.release()
      }
    }
    const snapshot = { providerId, configured: [], runtime: null }
    let releaseRead: () => void = () => undefined
    const mcpSnapshot = vi.fn(() => Promise.resolve({ data: snapshot }))
    const panels = createDaemonToolPanels({
      userDataDir: tempDir(),
      providerRegistry: {
        isRegistered: () => true,
        isDisabled: () => false,
        mcpSnapshot
      } as unknown as Parameters<typeof createDaemonToolPanels>[0]['providerRegistry'],
      withProviderOperation,
      profileIds: async (provider) => provider === providerId ? [profile, `${provider}:default`] : [],
      activeRuns: () => [],
      homeDir: '/home',
      currentCwd: () => '/workspace',
      remoteProjectRoots: () => []
    })

    const auth = gate.acquireAuthentication(providerOperationKey(providerId, profile))
    expect(auth.ok).toBe(true)
    if (auth.ok) {
      await expect(panels.mcpTrust({ providerId })).resolves.toEqual({
        snapshot: null,
        unavailable: '无法读取 MCP 配置状态'
      })
      expect(mcpSnapshot).not.toHaveBeenCalled()
      auth.release()
      // Earlier profile leases in the nested acquisition must also be released.
      const defaultProfile = gate.acquireAuthentication(providerOperationKey(providerId, `${providerId}:default`))
      expect(defaultProfile.ok).toBe(true)
      if (defaultProfile.ok) defaultProfile.release()
    }

    mcpSnapshot.mockImplementationOnce(() => new Promise((resolve) => {
      releaseRead = () => resolve({ data: snapshot })
    }))
    const reading = panels.mcpTrust({ providerId })
    await vi.waitFor(() => expect(mcpSnapshot).toHaveBeenCalledTimes(1))
    expect(gate.acquireAuthentication(providerOperationKey(providerId, profile))).toEqual({ ok: false, blockedBy: 'operation' })
    expect(gate.acquireAuthentication(providerOperationKey(providerId))).toEqual({ ok: false, blockedBy: 'operation' })
    const independent = gate.acquireAuthentication(providerOperationKey(other, `${other}:default`))
    expect(independent.ok).toBe(true)
    if (independent.ok) independent.release()
    releaseRead()
    await expect(reading).resolves.toEqual({ snapshot })
    const after = gate.acquireAuthentication(providerOperationKey(providerId, profile))
    expect(after.ok).toBe(true)
    if (after.ok) after.release()
  })
})
