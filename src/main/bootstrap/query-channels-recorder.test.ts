import { mkdtempSync, rmSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => state.userData } }))
vi.mock('../db', () => ({
  billingStateQuery: vi.fn(), importBillingFixture: vi.fn(), syncBillingAdmin: vi.fn(),
  statsQuery: vi.fn(), usageAnalyticsQuery: vi.fn(), usageAnalyticsWithCreditsQuery: vi.fn()
}))

const { writeRecorderContentCopies } = await import('../../shared/turn-capture/content-store')
const { appTraceContentRoot } = await import('../trace-tool-content')
const { providerCommandChannelHandlers, recorderContentChannelHandlers } = await import('./query-channels')
const { registerAgentRuntimeHandlers } = await import('./agent-runtime-ipc')
const { registerDaemonOwnedChannels } = await import('./daemon-owned-channels')
const { gateDaemonChannel, installDaemonChannelForwarder } = await import('../daemon-channel-gate')


type Table = Record<string, (...args: unknown[]) => Promise<unknown>>
const dirs: string[] = []
const tempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), 'scry-recorder-channels-')); dirs.push(dir); return dir }
afterEach(() => { vi.clearAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const text = (page: unknown): string => Buffer.from((page as { dataBase64: string }).dataBase64, 'base64').toString('utf8')

describe('trace content channel table', () => {
  it('reads only the App\'s own trace bodies, never a workspace data directory', async () => {
    // The App treats any tool writing into the workspace (a turn recorder included) as external:
    // a request that does not name the App trace source is refused before anything is read.
    const userData = tempDir()
    const ref = await writeRecorderContentCopies([appTraceContentRoot(userData, '/w')], 'trace body', 'utf8')
    const workspace = await realpath(tempDir())
    const table = recorderContentChannelHandlers({ userDataDir: () => userData, workspace: () => workspace, stillCurrent: () => true }) as Table
    await expect(table['agent:recorderContentPage']({ ref })).rejects.toThrow('invalid_content_source')
    await expect(table['agent:recorderContentPage']({ source: 'other', ref })).rejects.toThrow('invalid_content_source')
    await expect(table['agent:recorderContentPage'](null)).rejects.toThrow('invalid_content_source')
  })

  it('reads app trace bodies from the bucket of that workspace, none included', async () => {
    const userData = tempDir()
    const ref = await writeRecorderContentCopies([appTraceContentRoot(userData, '/w')], 'trace body', 'utf8')
    const loose = await writeRecorderContentCopies([appTraceContentRoot(userData, '')], 'no workspace', 'utf8')
    let cwd = '/w'
    const table = recorderContentChannelHandlers({ userDataDir: () => userData, workspace: () => cwd, stillCurrent: () => true }) as Table
    expect(text(await table['agent:recorderContentPage']({ source: 'app-trace', ref }))).toBe('trace body')
    cwd = ''
    expect(text(await table['agent:recorderContentPage']({ source: 'app-trace', ref: loose }))).toBe('no workspace')
    await expect(table['agent:recorderContentPage']({ source: 'app-trace', ref })).rejects.toThrow()
  })

  it('refuses an answer for a workspace that is no longer the selection', async () => {
    const userData = tempDir()
    const traced = await writeRecorderContentCopies([appTraceContentRoot(userData, '/w')], 'trace body', 'utf8')
    const stillCurrent = vi.fn(() => false)
    const table = recorderContentChannelHandlers({ userDataDir: () => userData, workspace: () => '/w', stillCurrent }) as Table
    await expect(table['agent:recorderContentPage']({ source: 'app-trace', ref: traced })).rejects.toThrow('recorder_workspace_changed')
    expect(stillCurrent).toHaveBeenCalledWith('/w')
  })

  it('hands the extra argument to the workspace resolver, which main ignores', async () => {
    const userData = tempDir()
    const loose = await writeRecorderContentCopies([appTraceContentRoot(userData, '')], 'no workspace', 'utf8')
    const workspace = vi.fn(() => '')
    const table = recorderContentChannelHandlers({ userDataDir: () => userData, workspace, stillCurrent: () => true }) as Table
    expect(text(await table['agent:recorderContentPage']({ source: 'app-trace', ref: loose }, '/claimed'))).toBe('no workspace')
    expect(workspace).toHaveBeenCalledWith('/claimed')
  })
})

describe('provider command channel table', () => {
  it('lists commands inside the Provider operation queue and keeps the envelope', async () => {
    const envelope = { providerId: 'pi', agentProfileId: 'pi:1', mode: 'read', state: 'unavailable', data: null, reason: 'not running', observedAt: 1 }
    const listCommands = vi.fn(async () => envelope)
    const withProviderOperation = vi.fn(async (_id: string, operation: () => unknown) => await operation())
    const table = providerCommandChannelHandlers({ providerRegistry: { listCommands } as never, withProviderOperation: withProviderOperation as never }) as Table
    const context = { providerId: 'pi', agentProfileId: 'pi:1' }
    await expect(table['agent:listCommands'](context)).resolves.toBe(envelope)
    expect(withProviderOperation).toHaveBeenCalledWith('pi', expect.any(Function), 'pi:1')
    expect(listCommands).toHaveBeenCalledWith(context)
  })
})

describe('the App asks the daemon for trace content', () => {
  it('appends the window selection, where the daemon reads', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
    const handleTrusted = ((channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, gateDaemonChannel(channel, listener))
    }) as never
    registerAgentRuntimeHandlers({
      handleTrusted, runs: { isViewed: () => false } as never, dockBadge: {} as never, activeRunSessionKey: () => null,
      getWindow: () => null, getCurrentCwd: () => '/projects/app', runTraces: {} as never, daemon: {} as never
    })
    registerDaemonOwnedChannels(handleTrusted, new Set(handlers.keys()))
    const forwarded = vi.fn(async () => ({ page: true }))
    const uninstall = installDaemonChannelForwarder(forwarded)
    try {
      const ref = { sha256: 'a'.repeat(64), bytes: 1, encoding: 'utf8' }
      await expect(handlers.get('agent:recorderContentPage')!({}, { source: 'app-trace', ref })).resolves.toEqual({ page: true })
      expect(forwarded).toHaveBeenCalledWith({ op: 'recorderContent', method: 'recorderContentPage', args: [{ source: 'app-trace', ref }, '/projects/app'], read: true })
    } finally {
      uninstall()
    }
  })
})
