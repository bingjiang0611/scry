import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectChatSnapshot, ProjectChatTask } from '@shared/project-chat'
import { openProjectConversation, observeProjectChat, readProjectConversation, watchProjectChat } from './project-chat'

const cwd = '/work/demo'
const rootId = 'root-id'
const task: ProjectChatTask = {
  taskId: 'task-id', parentRunId: 'parent-run', title: '检查配置', status: 'blocked', blocker: 'question', conversationId: 'child'
}
const snapshot: ProjectChatSnapshot = { cwd, rootId, tasks: [task], hasMore: false }
const root = { cwd, id: rootId, projectMain: true as const, title: '项目', revision: 1, turnCount: 0 }
const setup = () => ({
  projectChat: vi.fn(async () => snapshot),
  read: vi.fn(async (_id: string) => ({ summary: root })),
  pick: vi.fn(), current: vi.fn(() => true)
})

describe('opening the host-owned project conversation', () => {
  it('uses the dedicated project entry and selects the returned main by identity', async () => {
    const input = setup()
    await openProjectConversation(input, cwd)
    expect(input.projectChat).toHaveBeenCalledExactlyOnceWith({ cwd })
    expect(input.read).toHaveBeenCalledExactlyOnceWith(rootId)
    expect(input.pick).toHaveBeenCalledExactlyOnceWith(root)
  })

  it('does not replace a newer selection while reading the project', async () => {
    const input = setup()
    input.current.mockReturnValue(false)
    await openProjectConversation(input, cwd)
    expect(input.read).not.toHaveBeenCalled()
    expect(input.pick).not.toHaveBeenCalled()
  })

  it('uses a read-only query on reload and never regenerates or guesses a missing root', async () => {
    const input = setup()
    const selected = { rootId, conversationId: rootId }
    expect(await readProjectConversation(input, cwd, selected)).toEqual(root)
    expect(input.projectChat).toHaveBeenCalledExactlyOnceWith({ cwd, rootId })
    input.projectChat.mockResolvedValueOnce({ ...snapshot, rootId: 'different' })
    await expect(readProjectConversation(input, cwd, selected)).rejects.toThrow()
    expect(input.read).toHaveBeenCalledTimes(1)
    expect(await readProjectConversation(input, cwd, { rootId, conversationId: 'unknown' })).toBeNull()
    expect(input.read).toHaveBeenCalledTimes(1)
  })

  it('never opens an unrelated conversation, an archive or an unverified task', async () => {
    for (const changed of [{ cwd: '/work/other' }, { id: 'other' }, { projectMain: undefined }, { archivedAt: 123 }]) {
      const input = setup()
      await expect(openProjectConversation({ ...input, read: async () => ({ summary: { ...root, ...changed } }) }, cwd)).rejects.toThrow()
      expect(input.pick).not.toHaveBeenCalled()
    }
    const input = setup()
    await expect(openProjectConversation(input, cwd, { rootId, task: { ...task, conversationId: 'wrong' } })).rejects.toThrow()
    expect(input.read).not.toHaveBeenCalled()
    expect(input.pick).not.toHaveBeenCalled()
  })

  it('opens only the directly linked work thread and rechecks an existing root without creating one', async () => {
    const input = setup()
    const child = { ...root, id: 'child', projectMain: undefined, delegation: {
      taskId: task.taskId, parentRunId: task.parentRunId, parentSessionKey: rootId,
      commandId: 'command-id', intentHash: 'hash', providerId: 'rotom' as const,
      agentProfileId: 'rotom:default', permissionMode: 'default' as const
    } }
    await openProjectConversation({ ...input, read: async () => ({ summary: child }) }, cwd, { rootId, task })
    expect(input.projectChat).toHaveBeenCalledExactlyOnceWith({ cwd, rootId })
    expect(input.pick).toHaveBeenCalledExactlyOnceWith(child)
  })
})

describe('project task snapshots', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('reads the same root on collaboration events and focus, never in the background or after leaving', async () => {
    const page = Object.assign(new EventTarget(), { hidden: false })
    let changed: (() => void) | undefined
    const projectChat = vi.fn(async () => snapshot)
    const host = Object.assign(new EventTarget(), { scry: {
      conversations: { projectChat },
      onCollaborationChanged: (notify: () => void) => { changed = notify; return () => { changed = undefined } }
    } })
    vi.stubGlobal('window', host)
    vi.stubGlobal('document', page)
    const show = vi.fn()
    const watcher = watchProjectChat({ cwd, rootId }, show)
    await vi.waitFor(() => expect(show).toHaveBeenCalledWith({ snapshot }))
    page.hidden = true
    changed?.()
    expect(projectChat).toHaveBeenCalledTimes(1)
    page.hidden = false
    const empty = { ...snapshot, tasks: [] }
    projectChat.mockResolvedValueOnce(empty)
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith({ snapshot: empty }))
    projectChat.mockRejectedValueOnce(new Error('offline'))
    changed?.()
    await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith({ error: new Error('offline') }))
    host.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith({ snapshot }))
    watcher.close()
    host.dispatchEvent(new Event('focus'))
    page.dispatchEvent(new Event('visibilitychange'))
    expect(changed).toBeUndefined()
    expect(projectChat.mock.calls).toEqual(Array.from({ length: 4 }, () => [{ cwd, rootId }]))
  })

  it('coalesces changes during a read, publishes each completed read, and drops results after leaving the project', async () => {
    const deferred = () => {
      let resolve!: (value: ProjectChatSnapshot) => void
      const promise = new Promise<ProjectChatSnapshot>(done => { resolve = done })
      return { promise, resolve }
    }
    const first = deferred()
    const second = deferred()
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const show = vi.fn()
    const watcher = observeProjectChat(read, show)
    watcher.refresh()
    watcher.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    first.resolve(snapshot)
    await vi.waitFor(() => expect(show).toHaveBeenCalledExactlyOnceWith({ snapshot }))
    expect(read).toHaveBeenCalledTimes(2)
    watcher.close()
    second.resolve({ ...snapshot, tasks: [] })
    await second.promise
    expect(show).toHaveBeenCalledTimes(1)
  })
})
