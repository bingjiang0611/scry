import { describe, expect, it } from 'vitest'
import type { RemoteTarget } from '../app-types'
import type { ProjectChatTask } from '@shared/project-chat'
import { remoteDraftKey } from '../components/RemoteChatShared'
import { composerDraftKey, type ComposerDraft } from '../composer-drafts'
import { sessionComposerDraftKey } from '../app-model'
import { bindRemoteProject, remoteWorkbenchKey, metaPromptInsertion } from './remote-draft-owner'

const remote: RemoteTarget = { connectionId: 'host', cwd: '/workspace', generation: 7, projectMain: true }
const main = { rootId: 'project', conversationId: 'project' }
const task = { rootId: 'project', conversationId: 'worker' }
const ordinary = { ...remote, projectMain: undefined }
const keyFor = (target: typeof task) => remoteDraftKey(remote.connectionId, remote.cwd, undefined, target)
const draft = (input: string): ComposerDraft => ({ input, attachments: [] })

describe('visible composer ownership when opening the prompt library', () => {
  it.each([main, task])('appends only to the selected $conversationId, preserving both other drafts', target => {
    const route = bindRemoteProject(remote, remote, target)
    const key = remoteWorkbenchKey(route)
    expect(key).toBe(keyFor(target))
    const original = new Map([[remoteDraftKey('host', '/workspace'), draft('ordinary')], [keyFor(main), draft('main')], [keyFor(task), draft('child')]])
    const insert = metaPromptInsertion({ view: 'remote', draftKey: key, generation: remote.generation }, route, key)
    const drafts = insert!(original, 'prompt')
    for (const [id, value] of original) expect(drafts.get(id)).toEqual(id === keyFor(target)
      ? { ...value, input: value.input + '\n\nprompt' } : value)
  })

  it('never falls back to the ordinary composer when a project is unresolved, offline or changed', () => {
    const assigned = bindRemoteProject(remote, remote, task)!
    const captured = { view: 'remote' as const, draftKey: keyFor(task), generation: remote.generation }
    expect(remoteWorkbenchKey(remote)).toBeNull()
    expect(remoteWorkbenchKey(bindRemoteProject(assigned, remote, undefined))).toBeNull()
    for (const other of [remote, ordinary, null, { ...assigned, connectionId: 'other' }, { ...assigned, cwd: '/other' },
      { ...assigned, generation: assigned.generation + 1 }, bindRemoteProject(assigned, remote, main)]) {
      expect(metaPromptInsertion(captured, other, remoteWorkbenchKey(other))).toBeUndefined()
    }
    expect(metaPromptInsertion({ ...captured, draftKey: null }, assigned, keyFor(task))).toBeUndefined()
  })

  it('ignores an earlier project subscription after reopening the same directory', () => {
    const current = { ...remote, generation: remote.generation + 1 }
    const next = bindRemoteProject(current, current, main)
    expect(bindRemoteProject(next, remote, task)).toBe(next)
    expect(bindRemoteProject(next, remote, undefined)).toBe(next)
    expect(bindRemoteProject(ordinary, remote, main)).toBe(ordinary)
  })

  it('tracks the explicitly selected task and clears it when returning to main', () => {
    const taskRow: ProjectChatTask = { taskId: 'task', parentRunId: 'run', title: 'worker', status: 'pending', conversationId: 'worker' }
    const assigned = bindRemoteProject(remote, remote, task, taskRow)!
    expect(assigned.projectTask).toEqual(taskRow)
    // A component cleanup only unbinds the active target; the last explicit choice survives remount.
    const unbound = bindRemoteProject(assigned, remote, undefined)!
    expect(unbound.projectChat).toBeUndefined()
    expect(unbound.projectTask).toEqual(taskRow)
    const mainSelected = bindRemoteProject(assigned, remote, main, undefined)!
    expect(mainSelected.projectTask).toBeUndefined()
    const otherTask = bindRemoteProject(assigned, remote, task, { ...taskRow, conversationId: 'other', taskId: 'other' })!
    expect(otherTask.projectTask?.conversationId).toBe('other')
  })

  it('retains ordinary remote session keys', () => {
    expect(remoteWorkbenchKey(ordinary)).toBe(remoteDraftKey('host', '/workspace'))
    expect(remoteWorkbenchKey(ordinary, 'native')).toBe(remoteDraftKey('host', '/workspace', 'native'))
  })

  it('keeps local project, delegated and blank drafts apart, including when other drafts already exist', () => {
    const blank = sessionComposerDraftKey({ providerId: 'codex', cwd: remote.cwd, sessionId: null })
    const primary = composerDraftKey({ providerId: 'conversation', cwd: remote.cwd, sessionId: main.conversationId })
    const child = composerDraftKey({ providerId: 'conversation', cwd: remote.cwd, sessionId: task.conversationId })
    const originals = new Map([[blank, draft('ordinary')], [primary, draft('main')], [child, draft('task')]])
    for (let i = 0; i < 8; i++) originals.set('other-' + i, draft('independent'))
    for (const key of [primary, child, blank]) {
      const insert = metaPromptInsertion({ view: key === blank ? 'chat' : 'conversation', draftKey: key }, remote, null)
      const drafts = insert!(originals, 'next')
      for (const [id, value] of originals) expect(drafts.get(id)?.input).toBe(value.input + (id === key ? '\n\nnext' : ''))
    }
  })
})
