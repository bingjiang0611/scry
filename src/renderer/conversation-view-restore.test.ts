import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ConversationPage } from '@shared/conversation-api'
import { applyViewRestore, type PendingViewRestore } from './conversation-view-restore'
import { MAX_RESTORE_PAGES } from './side-chat-view-state'

function pageOf(count: number, nextBeforeOrdinal?: number): ConversationPage {
  return {
    turns: Array.from({ length: count }, (_, index) => ({ ordinal: index + 1 })),
    ...(nextBeforeOrdinal !== undefined ? { nextBeforeOrdinal } : {})
  } as unknown as ConversationPage
}

interface FakeAnchor {
  dataset: Record<string, string>
  getBoundingClientRect: () => { top: number }
}

function elementWith(anchorRunId: string | null) {
  const scrollTop = { value: 0 }
  const anchor: FakeAnchor | undefined = anchorRunId
    ? { dataset: {}, getBoundingClientRect: () => ({ top: 340 }) }
    : undefined
  const element = {
    scrollTop: 0,
    scrollHeight: 2000,
    anchor,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelector: (selector: string) => anchorRunId && selector.includes(anchorRunId)
      ? anchor
      : null,
  }
  return Object.defineProperty(element, 'scrollTop', {
    get: () => scrollTop.value,
    set: (next: number) => { scrollTop.value = next },
  }) as unknown as HTMLElement & { anchor?: FakeAnchor }
}

function pending(position: PendingViewRestore['position']): PendingViewRestore {
  return { conversationId: 'child', position, attempts: 0 }
}

const noop = () => undefined

beforeAll(() => {
  // The module escapes the anchor id; Node has no CSS object.
  Object.assign(globalThis, { CSS: { escape: (value: string) => value } })
})

describe('applyViewRestore', () => {
  it('ignores a commit of another conversation', () => {
    const requestOlder = vi.fn()
    const handled = applyViewRestore({ restore: pending({ atBottom: true, anchorOffset: 0, turnCount: 2 }), conversationId: 'parent',
      page: pageOf(2), element: elementWith(null), requestOlder, loadingOlder: false,
      follow: noop, clear: noop })
    expect(handled).toBe(false)
    expect(requestOlder).not.toHaveBeenCalled()
  })

  it('keeps a reader who was at the bottom pinned there', () => {
    const clear = vi.fn()
    const follow = vi.fn()
    const element = elementWith(null)
    expect(applyViewRestore({ restore: pending({ atBottom: true, anchorOffset: 0, turnCount: 2 }), conversationId: 'child',
      page: pageOf(2), element, requestOlder: noop, loadingOlder: false, follow, clear })).toBe(true)
    expect(follow).toHaveBeenCalledWith(true)
    expect(element.scrollTop).toBe(2000)
    expect(clear).toHaveBeenCalled()
  })

  it('positions a present anchor turn instead of an offset', () => {
    const element = elementWith('run-7')
    expect(applyViewRestore({ restore: pending({ atBottom: false, anchorRunId: 'run-7', anchorOffset: 40, turnCount: 2 }),
      conversationId: 'child', page: pageOf(2), element,
      requestOlder: noop, loadingOlder: false, follow: noop, clear: noop })).toBe(true)
    expect(element.scrollTop).toBe(200)
    expect(element.anchor?.dataset.restoreAnchor).toBe('true')
  })

  it('walks bounded older pages until the anchor appears', () => {
    const requestOlder = vi.fn()
    const clear = vi.fn()
    const restore = pending({ atBottom: false, anchorRunId: 'gone', anchorOffset: 12, turnCount: 4 })
    for (let step = 0; step < MAX_RESTORE_PAGES; step += 1) {
      applyViewRestore({ restore, conversationId: 'child', page: pageOf(4, 20),
        element: elementWith(null), requestOlder, loadingOlder: false, follow: noop, clear })
    }
    expect(requestOlder).toHaveBeenCalledTimes(MAX_RESTORE_PAGES)
    expect(restore.attempts).toBe(MAX_RESTORE_PAGES)
    const element = elementWith(null)
    applyViewRestore({ restore, conversationId: 'child', page: pageOf(4), element,
      requestOlder, loadingOlder: false, follow: noop, clear })
    expect(clear).toHaveBeenCalledOnce()
    expect(element.scrollTop).toBe(0)
  })

  it('waits while an older page is in flight', () => {
    const requestOlder = vi.fn()
    const restore = pending({ atBottom: false, anchorRunId: 'gone', anchorOffset: 0, turnCount: 4 })
    applyViewRestore({ restore, conversationId: 'child', page: pageOf(4, 20),
      element: elementWith(null), requestOlder, loadingOlder: true, follow: noop, clear: noop })
    expect(requestOlder).not.toHaveBeenCalled()
    expect(restore.attempts).toBe(0)
  })
})
