import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BackgroundWork } from '@shared/background-work'
import type { ConversationSummary } from '@shared/conversation-api'
import type { SessionMeta } from '../env'
import { composerDraftKey, createComposerDraftStore } from '../composer-drafts'
import { SessionRow, sessionRowPreviewText } from './SidebarSessionRow'
import { sessionPreviewPage } from '../session-preview'
import { SidebarConversationRow } from './SidebarConversationRow'

const session: SessionMeta = {
  sessionId: 'layout', providerId: 'claude', preview: '修复商品列表布局',
  mtime: 1, count: 1, runId: 'run-layout'
}
const noop = (): void => {}

const backgroundWork = (overrides: Partial<BackgroundWork> = {}): BackgroundWork => ({
  providerId: 'pi',
  phase: 'working',
  quiet: false,
  lastEventAt: 1,
  tasks: [],
  coverage: 'partial',
  taskStop: 'unavailable',
  ...overrides
})

function renderSession(overrides: Partial<SessionMeta> = {}, props: Partial<Parameters<typeof SessionRow>[0]> = {}): string {
  return renderToStaticMarkup(
    <SessionRow
      session={{ ...session, ...overrides }}
      relativeTime=""
      cwd="/repo"
      active={false}
      running={false}
      waitingForAnswer={false}
      unread={false}
      onPick={noop}
      onTogglePin={noop}
      onArchive={noop}
      {...props}
    />
  )
}

const conversation: ConversationSummary = {
  id: 'logical', cwd: '/repo', title: '逻辑会话', revision: 1, turnCount: 2, activeRunId: 'run-b'
}

function renderConversation(overrides: Partial<ConversationSummary> = {}, props: Partial<Parameters<typeof SidebarConversationRow>[0]> = {}): string {
  return renderToStaticMarkup(
    <SidebarConversationRow
      conversation={{ ...conversation, ...overrides }}
      active={false}
      unread={false}
      waitingForAnswer={false}
      {...props}
    />
  )
}

describe('session row preview contract', () => {
  it('does not hand the no-preview fallback to session selection as user prompt text', () => {
    expect(sessionRowPreviewText(undefined)).toBeUndefined()
    expect(sessionRowPreviewText('   ')).toBeUndefined()
    expect(sessionRowPreviewText('[prompt redacted]')).toBeUndefined()
    expect(sessionRowPreviewText('«REDACTED»')).toBeUndefined()
    expect(sessionRowPreviewText('  修复侧栏预览  ')).toBe('修复侧栏预览')
    expect(sessionPreviewPage('session-empty', sessionRowPreviewText(''))).toBeUndefined()
    expect(sessionPreviewPage('session-redacted', sessionRowPreviewText('[prompt redacted]'))).toBeUndefined()
  })
})

describe('session run row', () => {
  it('uses one two-line structure with the provider at the start of the meta line', () => {
    const html = renderSession({}, { active: true, running: true })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-active="true"')
    expect(html).toContain('data-run-state="running"')
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('aria-label="正在运行"')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
    expect(html).not.toContain('sb-run-done')
    // The provider moves to the meta line; the title line no longer carries it.
    expect(html.indexOf('sb-session-meta')).toBeLessThan(html.indexOf('provider-glyph'))
  })

  it('keeps an unselected running row free of a gutter icon', () => {
    const html = renderSession({}, { active: false, running: true })
    expect(html).toContain('data-live="true"')
    expect(html).not.toContain('data-active="true"')
    expect(html).not.toContain('sb-run-orb')
    expect(html).not.toContain('sb-row-marker')
  })

  it('marks a waiting question with the attention dot and keeps an accessible status', () => {
    const html = renderSession({}, { active: true, running: true, waitingForAnswer: true })
    expect(html).not.toContain('data-live="true"')
    expect(html).toContain('data-run-state="waiting"')
    expect(html).toContain('class="sb-question-pending sb-sr-only" role="status" aria-label="等待你的回答"')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('class="sb-running"')
  })

  it('keeps background waiting and quiet static on the attention dot', () => {
    for (const work of [backgroundWork({ phase: 'waiting' }), backgroundWork({ quiet: true })]) {
      const html = renderSession({}, { running: true, backgroundWork: work })
      expect(html).toContain('data-live="true"')
      expect(html).toContain('data-run-state="waiting"')
      expect(html).not.toContain('sb-row-marker')
      expect(html).not.toContain('sb-run-orb')
      expect(html).not.toContain('class="sb-running"')
    }
  })

  it('does not celebrate or expand a row that mounts already completed', () => {
    const html = renderSession({ runId: undefined, lastRunOutcome: 'completed' })
    expect(html).not.toContain('data-live="true"')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-state')
    expect(html).not.toContain('已完成')
  })

  it('keeps an unread explicit completion live until the user reads it', () => {
    const html = renderSession({ runId: undefined, lastRunOutcome: 'completed' }, { unread: true })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-run-state="completed"')
    expect(html).toContain('已完成')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-done')
  })

  it('shows unread alone as review state, not as success', () => {
    const html = renderSession({ runId: undefined }, { unread: true })
    expect(html).not.toContain('data-live="true"')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('sb-run-state')
    expect(html).not.toContain('sb-row-marker')
    expect(html).toContain('aria-label="有新结果，未查看"')
  })

  it('names a terminal failure instead of leaving the history silent', () => {
    const html = renderSession({ runId: undefined, lastRunOutcome: 'failed' })
    expect(html).toContain('data-run-state="failed"')
    expect(html).toContain('运行失败')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('sb-row-marker')
  })

  it('marks only worktree sessions with the branch glyph after the provider', () => {
    const plain = renderSession()
    expect(plain).not.toContain('class="sb-worktree"')
    const worktree = renderSession({ cwd: '/repo/.worktrees/feature' })
    expect(worktree).toContain('class="sb-worktree" role="img" aria-label="Worktree 会话"')
    expect(worktree.indexOf('sb-provider')).toBeLessThan(worktree.indexOf('sb-worktree'))
  })

  it('keeps unread, draft and action semantics on a live row', () => {
    const draftStore = createComposerDraftStore(new Map([[composerDraftKey({
      providerId: session.providerId, cwd: '/repo', sessionId: session.sessionId
    }), { input: '继续排查布局问题', attachments: [] }]]))
    const html = renderSession({}, { running: true, unread: true, draftStore })
    expect(html).toContain('aria-label="有新结果，未查看"')
    expect(html).toContain('aria-label="置顶会话：修复商品列表布局"')
    expect(html).toContain('aria-label="存档会话：修复商品列表布局"')
    expect(html).toContain('>草稿</span>')
    expect(html).toContain('sb-draft')
  })
})

describe('managed conversation run row', () => {
  it('shows the latest turn provider on every row that has one', () => {
    const lastTurn = { runId: 'run-b', providerId: 'codex' } as const
    expect(renderConversation({ lastTurn })).toContain('data-provider="codex"')
    expect(renderConversation({ lastTurn, activeRunId: 'run-c' })).not.toContain('data-provider=')
    const finished = { lastTurn, activeRunId: undefined, lastRunOutcome: 'completed' } as const
    expect(renderConversation(finished, { unread: true })).toContain('data-provider="codex"')
    expect(renderConversation(finished)).toContain('data-provider="codex"')
    expect(renderConversation({ activeRunId: undefined, lastRunOutcome: 'completed' })).not.toContain('data-provider=')
  })

  it('uses the same two-line treatment and allows archiving while running', () => {
    const html = renderConversation({}, { active: true, onArchive: async () => {}, onTogglePin: async () => {} })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-run-state="running"')
    expect(html).toContain('运行中')
    expect(html).not.toContain('2 轮')
    expect(html).not.toContain('sb-row-marker')
    expect(html).toContain('data-conversation-act="archive"')
    expect(html).not.toContain('disabled=""')
  })

  it('omits a stale provider glyph while a different run is active', () => {
    const html = renderConversation({
      activeRunId: 'run-new',
      lastTurn: { runId: 'run-old', providerId: 'claude' }
    })
    expect(html).not.toContain('provider-glyph')
    const matched = renderConversation({
      activeRunId: 'run-b',
      lastTurn: { runId: 'run-b', providerId: 'codex' }
    })
    expect(matched).toContain('provider-glyph')
  })

  it('keeps a waiting question compact and still', () => {
    const html = renderConversation({}, { waitingForAnswer: true })
    expect(html).not.toContain('data-live="true"')
    expect(html).toContain('data-run-state="waiting"')
    expect(html).toContain('需回答')
    expect(html).not.toContain('2 轮')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
    expect(html).not.toContain('sb-run-done')
  })

  it('keeps the failed outcome and actions after the run settles', () => {
    const html = renderConversation({ activeRunId: undefined, lastRunOutcome: 'failed' }, {
      onTogglePin: async () => {}, onArchive: async () => {}, onRename: async () => {}
    })
    expect(html).not.toContain('data-live="true"')
    expect(html).toContain('data-run-state="failed"')
    expect(html).toContain('class="sb-run-outcome" data-run-state="failed"')
    expect(html).toContain('运行失败')
    expect(html).not.toContain('2 轮')
    expect(html).not.toContain('sb-run-done')
    expect(html).toContain('aria-label="置顶对话：逻辑会话"')
    expect(html).toContain('aria-label="存档对话：逻辑会话"')
  })

  it('expands an unread explicit completion without replaying on mount', () => {
    const html = renderConversation({ activeRunId: undefined, lastRunOutcome: 'completed' }, { unread: true })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-run-state="completed"')
    expect(html).toContain('已完成')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-done')
  })

  it('leaves ordinary read history on a quiet neutral row', () => {
    const html = renderConversation({ activeRunId: undefined, lastRunOutcome: 'completed' })
    expect(html).not.toContain('data-live="true"')
    expect(html).not.toContain('2 轮')
    expect(html).not.toContain('sb-run-state')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('已完成')
  })

  it('never shows a check on a deleting row', () => {
    const pending = renderConversation({
      activeRunId: 'run-b',
      deletion: { status: 'pending', fingerprint: 'f' }
    }, { onArchive: async () => {}, onTogglePin: async () => {} })
    expect(pending).not.toContain('data-live="true"')
    expect(pending).toContain('删除未完成')
    expect(pending).not.toContain('sb-row-marker')
    expect(pending).not.toContain('sb-run-done')
    expect(pending).toContain('disabled=""')

    const complete = renderConversation({
      activeRunId: undefined,
      lastRunOutcome: 'completed',
      deletion: { status: 'complete', fingerprint: 'f' }
    }, { unread: true })
    expect(complete).toContain('副本待核对')
    expect(complete).not.toContain('data-live="true"')
    expect(complete).not.toContain('sb-run-done')
  })

  it('treats an unaccepted fork as attention, not as completed work', () => {
    const html = renderConversation({
      activeRunId: undefined,
      lastRunOutcome: 'completed',
      blockedReason: '原生分支结果尚未确认',
      fork: { sourceConversationId: 'parent', sourceRunId: 'run-a', bindingId: 'binding', status: 'pending' }
    }, { unread: true })
    expect(html).toContain('需核对')
    expect(html).not.toContain('data-live="true"')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-done')
    expect(html).not.toContain('已完成')
  })

  it('shows a running background command after the foreground turn settles', () => {
    const work = backgroundWork({ phase: 'waiting', tasks: [{
      taskId: 'job1', toolUseId: 'call-1', tool: 'Bash', description: 'job1',
      observedAt: 1, kind: 'command', state: 'running'
    }] })
    const html = renderConversation({
      activeRunId: undefined,
      lastRunOutcome: 'completed',
      lastTurn: { runId: 'run-b', providerId: 'pi' }
    }, { backgroundWork: work })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-run-state="waiting"')
    expect(html).toContain('后台命令运行中')
    expect(html).not.toContain('2 轮')
    expect(html).toContain('data-provider="pi"')
    expect(html).not.toContain('sb-row-marker')
    expect(html).not.toContain('sb-run-orb')
  })

  it('does not mistake an in-flight delivery note for a block', () => {
    const html = renderConversation({ blockedReason: '当前轮仍在投递' })
    expect(html).toContain('data-live="true"')
    expect(html).toContain('data-run-state="running"')
    expect(html).toContain('运行中')
    expect(html).not.toContain('sb-row-marker')
  })

  it('keeps archive available when a delivery outcome is unknown', () => {
    const html = renderConversation(
      { activeRunId: undefined, blockedReason: 'Qoder 原生 transcript 中未找到与本次投递一致的 user 消息' },
      { onTogglePin: async () => {}, onArchive: async () => {}, onRename: async () => {} }
    )
    expect(html).toContain('data-conversation-act="archive"')
    expect(html).not.toContain('disabled=""')
  })

  it('shows Rotom under its own Provider and replaces a redaction placeholder with a stable fallback', () => {
    const html = renderSession({ preview: '[prompt redacted]', providerId: 'rotom' as never, agentProfileId: 'rotom:default' },
      { running: true, waitingForAnswer: false })
    expect(html).toContain('data-provider="rotom"')
    expect(html).toContain('Rotom')
    expect(html).not.toMatch(/redacted/i)
    expect(html).toContain('(无预览)')
    const conversationHtml = renderConversation({ title: '[prompt redacted]' })
    expect(conversationHtml).not.toMatch(/redacted/i)
    expect(conversationHtml).toContain('未命名会话')
  })

  it('renders a delegated conversation with its real task identity from ConversationSummary.delegation', () => {
    const html = renderConversation({
      title: '[prompt redacted]',
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'parent-session', parentRunId: 'run-parent',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom', agentProfileId: 'rotom:default',
        permissionMode: 'full_access' }
    })
    expect(html).toContain('data-task-id="task-9f8e7d6c5b4a"')
    expect(html).toContain('任务 · 6c5b4a')
    expect(html).not.toMatch(/redacted/i)
    const named = renderConversation({
      title: '真实任务标题',
      delegation: { taskId: 'task-9f8e7d6c5b4a', parentSessionKey: 'parent-session', parentRunId: 'run-parent',
        commandId: 'cmd-12345678', intentHash: 'hash', providerId: 'rotom', agentProfileId: 'rotom:default',
        permissionMode: 'full_access' }
    })
    expect(named).toContain('真实任务标题')
    expect(named).toContain('data-task-id="task-9f8e7d6c5b4a"')
  })
})
