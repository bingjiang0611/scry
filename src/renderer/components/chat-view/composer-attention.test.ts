import { describe, expect, it, vi } from 'vitest'
import { buildComposerAttentionItems } from './composer-attention'
import { COMPOSER_BLOCKED_COPY } from '../../constants/copy'

describe('buildComposerAttentionItems', () => {
  it('deduplicates identical notice and blocked reasons', () => {
    const items = buildComposerAttentionItems({
      composerNotice: { tone: 'blocked', text: '对话已存档，恢复后可继续发送。' },
      sendBlockedReason: '对话已存档，恢复后可继续发送',
      showSendBlockedReason: true,
      hasDraft: true
    })
    expect(items).toHaveLength(1)
    expect(items[0].key).toBe('composer-notice:blocked')
  })

  it('attaches retry detection only to detection issues, never to send errors', () => {
    const retry = vi.fn()
    const errorOnly = buildComposerAttentionItems({
      composerError: '发送失败：宿主拒绝了请求',
      onRetryDetection: retry,
      hasDraft: true
    })
    expect(errorOnly).toHaveLength(1)
    expect(errorOnly[0].action).toBeUndefined()

    const withDetection = buildComposerAttentionItems({
      composerError: '发送失败：宿主拒绝了请求',
      detectionIssue: '未检测到 Claude Code',
      onRetryDetection: retry,
      hasDraft: true
    })
    expect(withDetection.find((item) => item.key === 'composer-error')?.action).toBeUndefined()
    expect(withDetection.find((item) => item.key === 'detection-issue')?.action?.label).toBe('重新检测')
  })

  it('excludes scanning copy from attention banners', () => {
    const items = buildComposerAttentionItems({
      detectionIssue: COMPOSER_BLOCKED_COPY.scanning,
      sendBlockedReason: COMPOSER_BLOCKED_COPY.scanning,
      showSendBlockedReason: true,
      hasDraft: true
    })
    expect(items).toHaveLength(0)
  })

  it('orders high-risk stop alerts ahead of info notices and keeps multiple high-risk items visible', () => {
    const items = buildComposerAttentionItems({
      busy: true,
      hasDraft: true,
      stopStatus: {
        tone: 'unsettled',
        label: 'Provider 未确认终止',
        hint: '任务可能还在后台运行',
        providerSettled: false
      },
      composerNotice: { tone: 'info', text: '旧 Agent 身份无法验证' },
      composerError: '宿主返回超时'
    })
    expect(items.map((item) => item.key)).toEqual([
      'run-stop:unsettled',
      'composer-error',
      'composer-notice:info'
    ])
    expect(items[0].highRisk).toBe(true)
    expect(items[1].highRisk).toBe(true)
    expect(items[2].highRisk).toBe(false)
  })
})
