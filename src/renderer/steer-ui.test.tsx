import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AssistantTurn, SteerEvidenceMessage } from './components/ChatTurn'
import { HostQueuePanel, type HostQueueActions } from './components/chat-view/HostQueuePanel'
import type { HostQueueItem } from './hooks/host-queue-model'
import { HOST_QUEUE_COPY } from './constants/host-queue-copy'

const actions: HostQueueActions = {
  busyRunId: null,
  entryText: () => 'follow up',
  move: () => {},
  edit: () => {},
  steer: () => {},
  remove: () => {},
  requeue: () => {}
}

function queueItem(over: Partial<HostQueueItem> = {}): HostQueueItem {
  return {
    runId: 'unknown', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: 'follow up',
    promptText: 'follow up', note: null, held: false, steerState: null, steerEvidence: null, steerReason: null,
    attachmentCount: 0, blocksLaterEntries: false, ...over
  }
}

const removeTag = (html: string) => html.match(/<button[^>]*queue-remove[^>]*>/)?.[0] ?? ''

/**
 * D1: the receipt lives on the host, so the panel decides what the user may still do with the entry.
 * A settled unknown receipt is deletable — the delete refuses to retract or resend, and says so —
 * while a steer still in flight owns the entry until it answers.
 */
describe('Steer renderer evidence', () => {
  it.each([
    { state: 'pending', steerState: 'pending' as const, evidence: { status: 'pending' as const }, busyRunId: null, removable: false, steer: 'disabled' },
    { state: 'unknown settled', steerState: 'unknown' as const, evidence: { status: 'unknown' as const }, busyRunId: null, removable: true, steer: 'absent' },
    { state: 'unknown with a write in flight', steerState: 'unknown' as const, evidence: { status: 'unknown' as const }, busyRunId: 'unknown', removable: false, steer: 'absent' },
    { state: 'ordinary entry', steerState: null, evidence: null, busyRunId: null, removable: true, steer: 'enabled' }
  ])('decides what a $state entry still allows', ({ steerState, evidence, busyRunId, removable, steer }) => {
    const html = renderToStaticMarkup(<HostQueuePanel
      actions={{ ...actions, busyRunId }}
      state={{ status: 'ready', items: [queueItem({
        steerState,
        steerEvidence: evidence === null ? null : { ...evidence, messageId: 'unknown', message: 'IPC timeout' }
      })] }}
    />)
    const remove = removeTag(html)
    expect(remove).not.toBe('')
    expect(remove.includes('disabled')).toBe(!removable)
    // An unsettled receipt is never offered a second steer: only requeue and delete.
    const steerButton = html.match(/<button[^>]*queue-steer[^>]*>/)?.[0]
    if (steer === 'absent') expect(steerButton).toBeUndefined()
    else expect(steerButton?.includes('disabled')).toBe(steer === 'disabled')
    if (steerState === 'unknown') {
      expect(html).toContain(HOST_QUEUE_COPY.requeue)
      expect(html).toContain(HOST_QUEUE_COPY.removeUnknown)
      expect(html).toContain('IPC timeout')
    }
  })

  it('corrects the retry hint on existing account-binding failures without rewriting the archived turn', () => {
    const turn = {
      runId: 'old-run', userText: 'continue', done: true, items: [],
      error: 'Qoder: account_changed_start_new_session',
      errorHint: '继续当前会话重试；若再次中止，请检查上游 Provider 状态与 Rotom 日志'
    }
    const html = renderToStaticMarkup(<AssistantTurn turn={turn} selectedId={null} onSelect={() => {}} />)
    expect(html).toContain('请新建会话')
    expect(html).not.toContain('继续当前会话重试')
    expect(html).toContain(turn.error)
    expect(turn.errorHint).toContain('继续当前会话重试')
  })

  it.each([false, true])('preserves account and transport recovery for old/new hints: %s', current => {
    const accountHint = 'Qoder 登录身份与会话绑定不一致。请新建会话后发送；在当前会话重试不会解除绑定。'
    const transportHint = '检查上游服务或代理是否同时支持 WebSocket 与 SSE'
    const turn = { runId: 'old-run', userText: 'continue', done: true, items: [],
      error: 'Qoder: account_changed_start_new_session (WebSocket error)',
      errorHint: current ? `${accountHint} ${transportHint}` : transportHint }
    const html = renderToStaticMarkup(<AssistantTurn turn={turn} selectedId={null} onSelect={() => {}} />)
    expect(html).toContain('请新建会话')
    expect(html).toContain(transportHint)
  })

  it('does not replace input-overflow recovery with an account hint', () => {
    const hint = '从失败处恢复：移除或压缩大图'
    const turn = { runId: 'old-run', userText: 'continue', done: true, items: [],
      error: 'Qoder: http_413 account_changed_start_new_session', errorHint: hint }
    const html = renderToStaticMarkup(<AssistantTurn turn={turn} selectedId={null} onSelect={() => {}} />)
    expect(html).toContain(hint)
    expect(html).not.toContain('当前会话重试不会解除绑定')
  })

  it('shows native acknowledgement and the original message without claiming model compliance', () => {
    const html = renderToStaticMarkup(
      <SteerEvidenceMessage evidence={{
        messageId: 'message-1',
        prompt: 'Use the smaller diff first',
        attachments: [],
        status: 'accepted'
      }} />
    )
    expect(html).toContain('Steer · Provider 已接收')
    expect(html).toContain('Use the smaller diff first')
    expect(html).not.toContain('原生回执不代表模型已读取或遵循')
    expect(html).not.toContain('模型已遵循')
  })

  it('renders only the latest lifecycle evidence for one message in a turn', () => {
    const html = renderToStaticMarkup(
      <AssistantTurn
        turn={{
          runId: 'run-1', userText: 'original', done: true,
          items: [
            { id: 'pending', ts: '1', runId: 'run-1', kind: 'human', stage: 'steer', steer: {
              messageId: 'message-3', prompt: 'follow up', attachments: [], status: 'pending'
            } },
            { id: 'accepted', ts: '2', runId: 'run-1', kind: 'human', stage: 'steer', steer: {
              messageId: 'message-3', prompt: 'follow up', attachments: [], status: 'accepted'
            } }
          ]
        }}
        selectedId={null}
        onSelect={() => {}}
      />
    )
    expect((html.match(/Steer ·/g) ?? []).length).toBe(1)
    expect(html).toContain('Provider 已接收')
    expect(html).not.toContain('提交中</b>')
  })

  it('keeps unknown evidence inspectable and explicit', () => {
    const html = renderToStaticMarkup(
      <SteerEvidenceMessage evidence={{
        messageId: 'message-2',
        prompt: 'Investigate the failing test',
        attachments: [],
        status: 'unknown',
        message: 'IPC timeout'
      }} />
    )
    expect(html).toContain('Steer · 结果未知')
    expect(html).toContain('IPC timeout')
  })
})
