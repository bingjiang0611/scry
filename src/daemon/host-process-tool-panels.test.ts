import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import { cryptoProvider } from '@peculiar/x509'
import { createRecentFoldersStore } from '../main/app-store'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import { createDaemonHostProcess } from './host-process'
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
