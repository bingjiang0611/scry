import { describe, expect, it, vi } from 'vitest'
import type { DesktopRemoteAPI, DesktopRemoteIntent } from '@shared/desktop-remote'
import type { RemoteHistoryTurnsPage } from '@shared/remote-history-turns'
import { intentMatches, projectSubmitError, remoteDraftKey } from './components/RemoteChatShared'
import { projectTurns, remoteHistory } from './remote-project-history'
import { RemotePromptQueueStore, remoteQueueKey } from './remote-prompt-queue'

const id = 'host-A'
const cwd = '/work'
const target = { rootId: 'main', conversationId: 'main' }
const child = { ...target, conversationId: 'child' }
const context = { cwd, providerId: 'codex', projectChat: target }
const page: RemoteHistoryTurnsPage = {
  source: 'managed_conversation', completeness: 'partial', snapshot: 'version', offset: 2, totalTurns: 3, hasOlder: true,
  turns: [{ runId: 'trace-id', userText: 'prompt', items: [{ kind: 'output', text: 'answer' }] }]
}

describe('remote project conversation', () => {
  it('explains rejected and unsupported sends without presenting them as delivered', () => {
    expect(projectSubmitError(new Error('desktop_remote_unknown_op'))).toContain('不支持')
    expect(projectSubmitError(new Error('desktop_remote_invalid_project_chat_target'))).toContain('未发送')
    expect(projectSubmitError(new Error('desktop_remote_orchestration_log_changed'))).toContain('重新打开项目')
    expect(projectSubmitError(new Error('desktop_remote_session_run_active'))).toContain('草稿')
    expect(projectSubmitError(new Error('desktop_remote_provider_authenticating'))).toContain('登录')
    expect(projectSubmitError(new Error('desktop_remote_capacity_exceeded'))).toContain('运行数')
    expect(projectSubmitError(new Error('desktop_remote_command_payload_conflict'))).toContain('内容不同')
    expect(projectSubmitError(new Error('intent_receipt_capacity_exceeded'))).not.toContain('运行数')
  })

  it('pages by verified project identity and host offset, never by provider session', async () => {
    const projectHistory = vi.fn().mockResolvedValue(page)
    const history = vi.fn()
    const api = { projectHistory, history } as unknown as DesktopRemoteAPI
    const first = await remoteHistory(api, id, context)
    expect(first).toMatchObject({ partial: true, before: 2, hasOlder: true, turns: [
      { runId: 'trace-id', userText: 'prompt', items: [{ kind: 'model', stage: 'text', text: 'answer' }] }
    ] })
    await remoteHistory(api, id, context, first)
    await remoteHistory(api, id, { ...context, projectChat: child })
    expect(projectHistory.mock.calls).toEqual([[id, { cwd, ...target }], [id, { cwd, ...target, before: 2 }], [id, { cwd, ...child }]])
    projectHistory.mockRejectedValueOnce(new Error('unknown_op'))
    await expect(remoteHistory(api, id, context)).rejects.toThrow('unknown_op')
    expect(history).not.toHaveBeenCalled()
  })

  it('does not render native history or fabricate a trace identity', () => {
    expect(() => projectTurns({ ...page, source: 'monolithic' })).toThrow()
    expect(() => projectTurns({ ...page, turns: [{ userText: '', items: [] }] })).toThrow()
  })

  it.each(['none', 'first', 'middle', 'last', 'legacy'])('keeps partial until every page is proven (gap: %s)', async gap => {
    const projectHistory = vi.fn()
    const api = { projectHistory } as unknown as DesktopRemoteAPI
    for (const [index, name] of ['first', 'middle', 'last'].entries()) {
      projectHistory.mockResolvedValueOnce({ ...page, offset: 2 - index, hasOlder: index !== 2,
        ...(gap === 'legacy' || gap === name ? {} : { pageComplete: true }) })
    }
    const first = await remoteHistory(api, id, context)
    const middle = await remoteHistory(api, id, context, first)
    const last = await remoteHistory(api, id, context, middle)
    expect([first.partial, middle.partial, last.partial]).toEqual([true, true, gap !== 'none'])
  })

  it('rejects stale pages instead of certifying a mixed project history', async () => {
    const projectHistory = vi.fn().mockResolvedValueOnce({ ...page, pageComplete: true })
    const api = { projectHistory } as unknown as DesktopRemoteAPI
    const first = await remoteHistory(api, id, context)
    for (const changed of [{ snapshot: 'different' }, { totalTurns: 4 }]) {
      projectHistory.mockResolvedValueOnce({ ...page, offset: 1, pageComplete: true, ...changed })
      await expect(remoteHistory(api, id, context, first)).rejects.toThrow()
    }
  })

  it('isolates project receipts, drafts and queued messages even when paths and provider names match', () => {
    const receipt: DesktopRemoteIntent = { context, connectionId: id, createdAt: 1, intentId: 'pending', status: 'unknown' }
    expect(intentMatches(receipt, context)).toBe(true)
    expect(intentMatches(receipt, { ...context, projectChat: child })).toBe(false)
    expect(intentMatches(receipt, { cwd, providerId: 'codex' })).toBe(false)
    const rootKey = remoteDraftKey(id, cwd, undefined, target)
    const keys = [rootKey, remoteDraftKey(id, cwd, undefined, child), remoteDraftKey(id, cwd),
      remoteDraftKey(id, cwd, target.rootId), remoteDraftKey('host-B', cwd, undefined, target)]
    expect(new Set(keys).size).toBe(keys.length)
    const queue = new RemotePromptQueueStore()
    queue.enqueue(remoteQueueKey(rootKey, 'codex'), id, { context, prompt: 'wait' })
    for (const key of keys.slice(1)) expect(queue.claim(remoteQueueKey(key, 'codex'))).toBeUndefined()
    expect(queue.claim(remoteQueueKey(rootKey, 'codex'))?.submission).toEqual({ context, prompt: 'wait', mode: 'queue' })
  })
})
