import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { expect, it, vi } from 'vitest'
import { registerTrustCheckedListener } from '../ipc-trust'
import { SourceControlService } from './service'
import { registerWorkspaceSelectionIpc } from './workspace-ipc'

it('rejects untrusted senders and malformed selection payloads before privileged methods run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scry-workspace-ipc-'))
  const service = new SourceControlService({
    userData: root, authorizeDirectory: cwd => cwd, unsettledDirectories: () => []
  })
  try {
    const reads = vi.spyOn(service, 'workspaceChoices').mockResolvedValue({ status: 'unavailable', reason: 'fixture' })
    const names = vi.spyOn(service, 'validateWorkspaceBranch').mockResolvedValue({ status: 'unavailable', reason: 'fixture' })
    const inspections = vi.spyOn(service, 'inspectWorkspaceStart').mockResolvedValue({ status: 'unavailable', reason: 'fixture' })
    const cancels = vi.spyOn(service, 'cancelWorkspaceStart').mockResolvedValue(false)
    const frame = { url: 'file:///app/renderer/index.html' }
    const contents = { mainFrame: frame }
    const win = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
    const handlers = new Map<string, (event: IpcMainInvokeEvent, request: unknown) => unknown>()
    registerWorkspaceSelectionIpc((channel, listener) => {
      registerTrustCheckedListener({ handle: (name, wrapped) => { handlers.set(name, wrapped) } },
        channel, () => win, frame.url, listener)
    }, service)
    const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
    const invoke = async (channel: string, payload: unknown, sender = event) => handlers.get(channel)!(sender, payload)
    const tools = { read: vi.fn(), configure: vi.fn(), snapshot: vi.fn() }
    vi.spyOn(service, 'worktreeTools').mockReturnValue(tools)
    const repo = { repositoryId: 'a'.repeat(64) }
    const change = { ...repo, operationId: '5cfb2fbf-8cc6-445d-9390-c0442b8925c2', expectedRevision: 'b'.repeat(64) }
    for (const [channel, payload] of [
      ['workspaceSelection:tools', repo],
      ['workspaceSelection:configure', { ...repo, action: 'clear' }],
      ['workspaceSelection:snapshot', { ...change, action: 'save' }]
    ] as const) {
      const untrusted = { ...event, senderFrame: { url: frame.url } } as unknown as IpcMainInvokeEvent
      await expect(invoke(channel, payload, untrusted)).rejects.toThrow('非可信 renderer')
      await expect(invoke(channel, { ...payload, repositoryId: '../other' })).rejects.toThrow()
    }
    await expect(invoke('workspaceSelection:configure', { ...repo, action: 'reuse', enabled: 'true' })).rejects.toThrow()
    await expect(invoke('workspaceSelection:snapshot', { ...change, action: 'restore', snapshotId: '../outside' })).rejects.toThrow()
    await expect(invoke('workspaceSelection:snapshot', { ...change, action: 'reset', path: '/outside' })).rejects.toThrow()
    for (const handler of Object.values(tools)) expect(handler).not.toHaveBeenCalled()
    await invoke('workspaceSelection:snapshot', { ...change, action: 'save', path: '/outside', command: 'git push' })
    expect(tools.snapshot).toHaveBeenCalledExactlyOnceWith({ ...change, action: 'save' })
    const requests = [
      ['workspaceSelection:read', { cwd: root, kind: 'branches' }],
      ['workspaceSelection:validateBranch', { repositoryId: 'a'.repeat(64), name: 'valid' }],
      ['workspaceSelection:inspectStart', { repositoryId: 'a'.repeat(64), operationId: 'f4826a0a-ef56-4309-8d70-e3cd76f0181c' }],
      ['workspaceSelection:cancelStart', { repositoryId: 'a'.repeat(64), operationId: 'f4826a0a-ef56-4309-8d70-e3cd76f0181c' }]
    ] as const
    for (const [channel, payload] of requests) {
      for (const sender of [
        { ...event, sender: {} },
        { ...event, senderFrame: { url: frame.url } }
      ]) await expect(invoke(channel, payload, sender as IpcMainInvokeEvent)).rejects.toThrow('非可信 renderer')
      for (const invalid of [null, [], 1, {}]) await expect(invoke(channel, invalid)).rejects.toThrow()
    }
    for (const payload of [
      { cwd: root, kind: 'arbitrary-command' },
      { cwd: root, kind: 'branches', query: '\0' },
      { cwd: root, kind: 'branches', cursor: { revision: 'a'.repeat(24), offset: -1 } },
      { cwd: root, kind: 'branches', cursor: { revision: 'a'.repeat(24), offset: 1001 } },
      { cwd: root, kind: 'branches', cursor: { revision: 'stale', offset: 100 } }
    ]) await expect(invoke('workspaceSelection:read', payload)).rejects.toThrow()
    await expect(invoke('workspaceSelection:validateBranch', { repositoryId: '../escape', name: 'valid' })).rejects.toThrow()
    await expect(invoke('workspaceSelection:inspectStart', { repositoryId: 'a'.repeat(64), operationId: '../escape' })).rejects.toThrow()
    await expect(invoke('workspaceSelection:cancelStart', { repositoryId: 'a'.repeat(64), operationId: '../escape' })).rejects.toThrow()
    expect(reads).not.toHaveBeenCalled()
    expect(names).not.toHaveBeenCalled()
    expect(inspections).not.toHaveBeenCalled()
    expect(cancels).not.toHaveBeenCalled()
    for (const [channel, payload] of requests.slice(0, 3)) await expect(invoke(channel, payload))
      .resolves.toEqual({ status: 'unavailable', reason: 'fixture' })
    await expect(invoke(requests[3][0], requests[3][1])).resolves.toBe(false)
    expect(reads).toHaveBeenCalledExactlyOnceWith(requests[0][1])
    expect(names).toHaveBeenCalledExactlyOnceWith(requests[1][1])
    expect(inspections).toHaveBeenCalledExactlyOnceWith(requests[2][1])
    expect(cancels).toHaveBeenCalledExactlyOnceWith(requests[3][1])
    reads.mockClear()
    names.mockClear()
    inspections.mockClear()
    cancels.mockClear()
    frame.url = 'https://untrusted.invalid/'
    for (const [channel, payload] of requests) await expect(invoke(channel, payload)).rejects.toThrow('非可信 renderer')
    expect(reads).not.toHaveBeenCalled()
    expect(names).not.toHaveBeenCalled()
    expect(inspections).not.toHaveBeenCalled()
    expect(cancels).not.toHaveBeenCalled()
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
