import { describe, expect, it } from 'vitest'
import type { CollaborationMember, CollaborationThread, SessionCollaboration } from '@shared/session-messaging-ipc'
import {
  collaborationCollaboratorCount,
  collaborationCollaborators,
  collaborationCounts,
  collaborationDelegation,
  collaborationMemberView,
  collaborationRootTask,
  collaborationStopTargets,
  collaborationStatusLabel,
  collaborationStatusPriority,
  collaborationTask,
  collaborationThreadActive,
  collaborationThreadCounts,
  collaborationThreadCurrentRound,
  collaborationThreadRootIds,
  collaborationThreads,
  collaborationThreadStatus,
  collaborationThreadStopTarget,
  collaborationTitle,
  withConversationDelegations
} from './collaboration-model'
import { groupCollaborationRows, collaborationMemberForConversation, collaborationMemberForSession, delegationMemberForConversation } from './sidebar-collaboration'

const member = (partial: Partial<CollaborationMember> & { sessionKey: string }): CollaborationMember => ({
  parentKey: null, title: null, provider: 'pi', status: 'running', task: null, at: 1, target: null, ...partial
})

const rotomDelegated = {
  rowId: 'root\0rotom',
  parentRowId: 'root',
  parentKey: 'conversation:root',
  sessionKey: 'native:rotom',
  title: '[prompt redacted]',
  task: '**Prompt redacted**',
  provider: 'rotom',
  status: 'waiting',
  at: 5,
  target: { kind: 'native', cwd: '/repo', sessionId: 'rotom-session', externalSessionId: 'rotom-native', profile: 'rotom:default' },
  taskId: 'task-9f8e7d6c5b4a',
  parentRunId: 'run-parent-123456',
  grantId: 'grant-1'
} as unknown as CollaborationMember

describe('collaboration display model', () => {
  it('never prints a redaction placeholder as a title and keeps public task identity', () => {
    const title = collaborationTitle(rotomDelegated)
    expect(title).toBe('任务 · 6c5b4a')
    expect(title).not.toMatch(/redacted/i)
    expect(collaborationTask(rotomDelegated)).toBeUndefined()
    expect(collaborationDelegation(rotomDelegated)).toEqual({
      taskId: 'task-9f8e7d6c5b4a', parentRunId: 'run-parent-123456', grantId: 'grant-1'
    })
  })

  it('keeps safe public titles and removes bare host paths', () => {
    expect(collaborationTitle(member({ sessionKey: 'a', title: '排查 Rotom 后台任务' }))).toBe('排查 Rotom 后台任务')
    expect(collaborationTitle(member({ sessionKey: 'b', task: '读取 /Users/me/private/plan.md' }))).toBe('读取 本地文件「plan.md」')
    expect(collaborationTask(member({ sessionKey: 'c', task: '读取 /Users/me/private/plan.md' }))).toBeUndefined()
    expect(collaborationTask(member({ sessionKey: 'd', title: '读取 /Users/me/private/plan.md', task: '补充说明' }))).toBe('补充说明')
  })

  it('hides filesystem paths in other active root task labels', () => {
    const root = (task: string | null) => ({ rootId: 'task-9f8e7d6c5b4a', pending: 1, task, sessionKeys: ['conversation:root'], status: 'running' as const, active: true })
    expect(collaborationRootTask(root('读取 /Users/me/private/plan.md'))).toBe('读取 本地文件「plan.md」')
    expect(collaborationRootTask(root('排查 Rotom 后台任务'))).toBe('排查 Rotom 后台任务')
    expect(collaborationRootTask(root('[prompt redacted]'))).toBe('任务 · 6c5b4a')
    expect(collaborationRootTask(root(null))).toBe('任务 · 6c5b4a')
  })

  it('drops whitespace-only lineage ids so matching conversation delegation fills them', () => {
    const spaced = {
      ...member({ sessionKey: 'native:rotom', title: '[prompt redacted]', provider: 'rotom' as never,
        target: { kind: 'conversation', conversationId: 'rotom-child' } }),
      taskId: '   ', parentRunId: ' ', grantId: '\t'
    } as unknown as CollaborationMember
    const view = collaborationMemberView(spaced)
    expect(view.taskId).toBeUndefined()
    expect(view.parentRunId).toBeUndefined()
    expect(view.grantId).toBeUndefined()
    expect('taskId' in view).toBe(false)
    expect(collaborationDelegation(spaced)).toEqual({})

    const padded = {
      ...member({ sessionKey: 'native:padded' }),
      taskId: ' task-123456 ', parentRunId: ' run-parent ', grantId: ' grant-1 '
    } as unknown as CollaborationMember
    expect(collaborationDelegation(padded)).toEqual({ taskId: 'task-123456', parentRunId: 'run-parent', grantId: 'grant-1' })

    const conversation = {
      id: 'rotom-child', cwd: '/repo', title: '[prompt redacted]', revision: 1, turnCount: 1,
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'conversation:root', parentRunId: 'run-parent-123456',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom' as const, agentProfileId: 'rotom:default',
        permissionMode: 'full_access' as const }
    }
    const tree: SessionCollaboration = {
      rootId: 'conversation:root', pending: 0, roots: [],
      members: [
        member({ rowId: 'root', sessionKey: 'conversation:root', title: '主会话', target: { kind: 'conversation', conversationId: 'root' } }),
        spaced
      ]
    }
    const enriched = withConversationDelegations(tree, [conversation])!
    expect(collaborationDelegation(enriched.members[1]!)).toEqual({ taskId: 'task-9f8e7d6c5b4a', parentRunId: 'run-parent-123456' })
    expect(collaborationTitle(enriched.members[1]!)).toBe('任务 · 6c5b4a')
  })

  it('distinguishes waiting and lost from ended work', () => {
    expect(collaborationStatusLabel('waiting')).toBe('等待中')
    expect(collaborationStatusLabel('lost')).toBe('已失联')
    expect(collaborationStatusLabel('future_state')).toBe('状态未知')
    expect(collaborationStatusPriority('waiting')).toBeGreaterThan(collaborationStatusPriority('completed'))
    expect(collaborationStatusPriority('lost')).toBe(collaborationStatusPriority('unknown'))
  })

  it('treats inherited object keys as unknown statuses, not labels or priorities', () => {
    for (const status of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(collaborationStatusLabel(status), status).toBe('状态未知')
      expect(collaborationStatusPriority(status), status).toBe(collaborationStatusPriority('unknown'))
    }
  })

  it('counts distinct collaborators once and prefers active evidence for duplicates', () => {
    const tree: SessionCollaboration = {
      rootId: 'root',
      pending: 2,
      roots: [],
      members: [
        member({ rowId: 'a', sessionKey: 'a', title: '主任务' }),
        member({ rowId: 'x', parentRowId: 'a', sessionKey: 'b', status: 'completed', title: 'B' }),
        member({ rowId: 'y', parentRowId: 'a', sessionKey: 'b', status: 'waiting' as never, title: 'B' }),
        member({ rowId: 'z', parentRowId: 'y', sessionKey: 'c', status: 'lost' as never, title: 'C' })
      ]
    }
    expect(collaborationCollaboratorCount(tree)).toBe(2)
    expect(collaborationCollaborators(tree).map(row => [row.sessionKey, row.status])).toEqual([['b', 'waiting'], ['c', 'lost']])
    expect(collaborationCounts(tree)).toEqual([
      { status: 'waiting', label: '等待中', count: 1 },
      { status: 'lost', label: '已失联', count: 1 }
    ])
  })
})

describe('sidebar collaboration matching and folding', () => {
  const members: CollaborationMember[] = [
    member({ sessionKey: 'conversation:root', title: '主会话', target: { kind: 'conversation', conversationId: 'root' } }),
    member({ rowId: 'root\0rotom', parentRowId: 'conversation:root', parentKey: 'conversation:root',
      sessionKey: 'native:rotom', provider: 'rotom' as never, status: 'waiting' as never, title: '[prompt redacted]',
      target: { kind: 'native', cwd: '/repo', sessionId: 'rotom-session', externalSessionId: 'rotom-native', profile: 'rotom:default' } })
  ]

  it('matches conversations and native sessions by host target identity', () => {
    expect(collaborationMemberForConversation({ id: 'root', cwd: '/repo', title: '主会话', revision: 1, turnCount: 1 }, members))
      .toBe(members[0])
    expect(collaborationMemberForSession('/repo', {
      sessionId: 'local-alias', externalSessionId: 'rotom-native', providerId: 'pi', agentProfileId: 'rotom:default',
      mtime: 1, preview: '[prompt redacted]', count: 1
    }, members)).toBe(members[1])
    expect(collaborationMemberForSession('/other', {
      sessionId: 'rotom-session', providerId: 'pi', mtime: 1, preview: 'x', count: 1
    }, members)).toBeUndefined()
  })

  it('folds real parent/child rows and keeps unmatched or orphaned rows visible', () => {
    const rows = [
      { key: 'conversation:root', value: 'root', member: members[0], memberKey: 'conversation:root' },
      { key: 'native:rotom', value: 'child', member: members[1], memberKey: 'root\0rotom' },
      { key: 'native:other', value: 'other' }
    ]
    const { groups, single } = groupCollaborationRows(rows)
    expect(groups).toHaveLength(1)
    expect(groups[0]!.root.value).toBe('root')
    expect(groups[0]!.children.map(row => [row.value, row.depth])).toEqual([['child', 1]])
    expect(single.map(row => row.value)).toEqual(['other'])
  })

  it('keeps a nested branch under its parent even when the tree root is in another project', () => {
    const child = members[1]
    const grandchild = member({ rowId: 'root\0rotom\0tool', parentRowId: 'root\0rotom', sessionKey: 'native:tool', title: '验证' })
    const rows = [
      { key: 'native:rotom', value: 'child', member: child, memberKey: 'root\0rotom' },
      { key: 'native:tool', value: 'grandchild', member: grandchild, memberKey: 'root\0rotom\0tool' }
    ]
    const { groups } = groupCollaborationRows(rows)
    expect(groups).toHaveLength(1)
    expect(groups[0]!.root.value).toBe('child')
    expect(groups[0]!.children.map(row => [row.value, row.depth])).toEqual([['grandchild', 1]])
  })

  it('enriches collaboration members from ConversationSummary.delegation without inventing task ids', () => {
    const conversation = {
      id: 'rotom-child', cwd: '/repo', title: '[prompt redacted]', revision: 1, turnCount: 1,
      lastRunOutcome: 'completed' as const,
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'conversation:root', parentRunId: 'run-parent-123456',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom' as const, agentProfileId: 'rotom:default',
        permissionMode: 'full_access' as const }
    }
    const tree: SessionCollaboration = {
      rootId: 'conversation:root', pending: 0, roots: [],
      members: [
        member({ rowId: 'root', sessionKey: 'conversation:root', title: '主会话', target: { kind: 'conversation', conversationId: 'root' } }),
        member({ rowId: 'root\0rotom', parentRowId: 'root', sessionKey: 'native:rotom', provider: 'rotom' as never,
          status: 'completed', title: '[prompt redacted]',
          target: { kind: 'conversation', conversationId: 'rotom-child' } })
      ]
    }
    const enriched = withConversationDelegations(tree, [conversation])!
    expect(collaborationDelegation(enriched.members[1]!)).toEqual({ taskId: 'task-9f8e7d6c5b4a', parentRunId: 'run-parent-123456' })
    expect(collaborationTitle(enriched.members[1]!)).toBe('任务 · 6c5b4a')
    expect(enriched.members[1]!.status).toBe('completed')
    // A host-provided taskId is never overwritten, and unrelated members stay untouched.
    expect(enriched.members[0]).toBe(tree.members[0])
    // Without a matching conversation the member keeps its exact shape.
    expect(withConversationDelegations(tree, [])).toBe(tree)
  })

  it('derives a grouping parent only from a real delegation parentSessionKey present in the snapshot', () => {
    const conversation = {
      id: 'rotom-child', cwd: '/repo', title: '[prompt redacted]', revision: 1, turnCount: 1, activeRunId: 'run-child',
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'conversation:root', parentRunId: 'run-parent-123456',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom' as const, agentProfileId: 'rotom:default',
        permissionMode: 'full_access' as const }
    }
    const root = member({ rowId: 'root', sessionKey: 'conversation:root', title: '主会话',
      target: { kind: 'conversation', conversationId: 'root' } })
    const delegated = delegationMemberForConversation(conversation, [root])!
    expect(delegated.parentRowId).toBe('root')
    expect(delegated.parentKey).toBe('conversation:root')
    expect(delegated.provider).toBe('rotom')
    expect(delegated.status).toBe('running')
    expect(delegationMemberForConversation(conversation, [])).toBeUndefined()
  })

  it('keeps synthesized delegation status aligned with host run outcomes', () => {
    const root = member({ rowId: 'root', sessionKey: 'conversation:root', title: '主会话',
      target: { kind: 'conversation', conversationId: 'root' } })
    const conversation = (outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted' | undefined,
      activeRunId?: string) => ({
      id: 'rotom-child', cwd: '/repo', title: '子任务', revision: 1, turnCount: 1, activeRunId, lastRunOutcome: outcome,
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'conversation:root', parentRunId: 'run-parent-123456',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom' as const, agentProfileId: 'rotom:default',
        permissionMode: 'full_access' as const }
    })
    expect(delegationMemberForConversation(conversation('completed'), [root])!.status).toBe('completed')
    expect(delegationMemberForConversation(conversation('failed'), [root])!.status).toBe('failed')
    expect(delegationMemberForConversation(conversation('cancelled'), [root])!.status).toBe('stopped')
    expect(delegationMemberForConversation(conversation('interrupted'), [root])!.status).toBe('unknown')
    expect(delegationMemberForConversation(conversation(undefined), [root])!.status).toBe('unknown')
    expect(delegationMemberForConversation(conversation('interrupted', 'run-next'), [root])!.status).toBe('running')
    expect(delegationMemberForConversation(conversation('interrupted'), [])).toBeUndefined()
  })

  it('resolves a parent referenced by sessionKey when its rowId differs', () => {
    const root = member({ rowId: 'root-row', sessionKey: 'root-session', target: { kind: 'conversation', conversationId: 'r' } })
    const child = member({ rowId: 'child-row', parentRowId: null, parentKey: 'root-session', sessionKey: 'child-session',
      target: { kind: 'conversation', conversationId: 'c' } })
    const rows = [
      { key: 'root', value: 'root', member: root, memberKey: 'root-row' },
      { key: 'child', value: 'child', member: child, memberKey: 'child-row' }
    ]
    const { groups, single } = groupCollaborationRows(rows)
    expect(single).toEqual([])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.root.value).toBe('root')
    expect(groups[0]!.children.map(row => [row.value, row.depth])).toEqual([['child', 1]])
  })

  it('merges per-thread rounds, uses the latest round as primary, and drops only ended statuses from active', () => {
    const thread = (id: string, status: CollaborationThread['status'], rounds: CollaborationThread['rounds'], canStop = false): CollaborationThread => ({
      threadId: id, rootId: `root-${id}`, parentThreadId: null, sessionKey: id, parentKey: null,
      title: id, provider: 'codex', status, at: 1, task: rounds.at(-1)?.task ?? null, target: null,
      rounds, canStop
    })
    const first = thread('one', 'completed', [{ runId: 'run-1', status: 'completed', at: 1, task: '第一轮' }])
    const continued = {
      ...thread('one', 'running', [
        { runId: 'run-1', status: 'completed', at: 1, task: '第一轮' },
        { runId: 'run-2', status: 'running', at: 5, task: '第二轮' }
      ], true),
      stopRunId: 'run-2'
    }
    const tree: SessionCollaboration = {
      rootId: 'root-one', pending: 1, roots: [], members: [], threads: [first, continued, thread('two', 'failed', [
        { runId: 'run-3', status: 'failed', at: 3, task: '失败轮' }
      ])]
    }
    const threads = collaborationThreads(tree)
    expect(threads.map(item => item.threadId)).toEqual(['one', 'two'])
    expect(collaborationThreadCurrentRound(threads[0]!).runId).toBe('run-2')
    expect(threads[0]!.rounds).toHaveLength(2)
    expect(collaborationThreadActive(threads[0]!)).toBe(true)
    expect(collaborationThreadActive(threads[1]!)).toBe(false)
    expect(collaborationThreadCounts(threads)).toEqual({ all: 2, active: 1, ended: 1 })
    const missingStopRun = {
      ...thread('four', 'stopped', [
        { runId: 'run-4', status: 'queued', at: 4, task: '仍在运行' },
        { runId: 'run-5', status: 'stopped', at: 6, task: '已停止' }
      ], true),
      stopRunId: 'run-4'
    }
    expect(collaborationThreadActive(missingStopRun)).toBe(false)
    expect(collaborationThreadStopTarget(missingStopRun)).toBeUndefined()
    expect(collaborationStopTargets([missingStopRun], undefined, 'root-four')).toEqual([{ rootId: 'root-four', runId: 'run-4' }])
    const crossRoot: CollaborationThread = {
      ...thread('five', 'completed', [
        { runId: 'run-6', status: 'queued', at: 1, task: '旧根进行中', rootId: 'root-old', canStop: true },
        { runId: 'run-7', status: 'completed', at: 5, task: '新根已完成', rootId: 'root-new', canStop: false }
      ], true),
      rootId: 'root-new', rootIds: ['root-old', 'root-new'], stopRunId: 'run-6'
    }
    expect(collaborationThreadRootIds(crossRoot)).toEqual(['root-old', 'root-new'])
    expect(collaborationThreadStopTarget(crossRoot)).toBeUndefined()
    const endedCurrentWithActiveHistory: CollaborationThread = {
      ...thread('seven', 'stopped', [
        { runId: 'run-10', status: 'queued', at: 1, task: '历史仍运行', rootId: 'root-same' },
        { runId: 'run-11', status: 'stopped', at: 5, task: '当前已停止', rootId: 'root-same' }
      ], false),
      stopRunId: null
    }
    expect(collaborationThreadStatus(endedCurrentWithActiveHistory)).toBe('stopped')
    expect(collaborationThreadActive(endedCurrentWithActiveHistory)).toBe(false)
    expect(collaborationThreadCounts([endedCurrentWithActiveHistory])).toEqual({ all: 1, active: 0, ended: 1 })
    expect(collaborationThreadStopTarget(crossRoot, 'root-old')).toEqual({ rootId: 'root-old', runId: 'run-6' })
    expect(collaborationThreadStopTarget(crossRoot, 'root-new')).toBeUndefined()
    const olderActiveInSameRoot: CollaborationThread = {
      ...thread('six', 'stopping', [
        { runId: 'run-8', status: 'queued', at: 1, task: '旧轮进行中', rootId: 'root-same', canStop: true },
        { runId: 'run-9', status: 'stopping', at: 5, task: '当前轮停止中', rootId: 'root-same', canStop: false }
      ], false),
      stopRunId: null
    }
    expect(collaborationThreadStopTarget(olderActiveInSameRoot, 'root-same')).toBeUndefined()
    expect(collaborationStopTargets([olderActiveInSameRoot], undefined, 'root-same')).toEqual([])
  })

  it('targets only the authorized current round of the requested threads', () => {
    const thread = (id: string, rootId: string, canStop: boolean, runId: string): CollaborationThread => ({
      threadId: id, rootId, parentThreadId: null, sessionKey: id, parentKey: null,
      title: id, provider: 'codex', status: 'running', at: 5, task: '当前轮', target: null,
      rounds: [
        { runId: `old-${runId}`, status: 'completed', at: 1, task: '上一轮' },
        { runId, status: 'running', at: 5, task: '当前轮' }
      ],
      canStop
    })
    const threads = [
      thread('one', 'root-one', true, 'run-current-one'),
      thread('two', 'root-two', true, 'run-current-two'),
      thread('three', 'root-three', false, 'run-current-three')
    ]
    expect(collaborationStopTargets(threads)).toEqual([
      { rootId: 'root-one', runId: 'run-current-one' },
      { rootId: 'root-two', runId: 'run-current-two' }
    ])
    expect(collaborationStopTargets(threads, new Set(['two']))).toEqual([
      { rootId: 'root-two', runId: 'run-current-two' }
    ])
  })
})
