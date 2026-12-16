import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { chatBottomStickinessAfterScroll, observeChatBottomLayout, scrollChatToBottomIfNeeded, transcriptGrowthAboveEdge } from './chat-scroll'

function scrollBox() {
  const element = {
    scrollHeight: 687, clientHeight: 545, scrollTop: 0,
    scrollTo: ({ top }: { top: number }) => { element.scrollTop = Math.min(top, element.scrollHeight - element.clientHeight) }
  }
  return element
}

describe('automatic bottom scroll events', () => {
  it('uses the same element identity when remote chat consumes its pin event', () => {
    const remote = readFileSync(new URL('./components/RemoteChatPresentation.tsx', import.meta.url), 'utf8')
    expect(remote).toContain('chatBottomStickinessAfterScroll(history, openingLatest.current)')
    expect(remote).not.toContain('chatBottomStickinessAfterScroll(position, openingLatest.current)')
  })

  it('keeps following when a queued pin arrives after the viewport shrinks', () => {
    const element = scrollBox()
    scrollChatToBottomIfNeeded(element, true)
    expect(element.scrollTop).toBe(142)
    element.clientHeight = 365
    expect(chatBottomStickinessAfterScroll(element, false)).toBe(true)
  })

  it('lets a real move away cancel following and consumes the pending pin', () => {
    const element = scrollBox()
    scrollChatToBottomIfNeeded(element, true)
    element.clientHeight = 365
    element.scrollTop = 0
    expect(chatBottomStickinessAfterScroll(element, false)).toBe(false)
    element.scrollTop = 142
    expect(chatBottomStickinessAfterScroll(element, false)).toBe(false)
  })

  it('does not claim an event when a pin did not change the offset', () => {
    const element = scrollBox()
    element.scrollTop = 142
    scrollChatToBottomIfNeeded(element, true)
    element.clientHeight = 365
    expect(chatBottomStickinessAfterScroll(element, false)).toBe(false)
  })
})

describe('transcriptGrowthAboveEdge', () => {
  it('compensates a materialized turn whose top is above the edge', () => {
    expect(transcriptGrowthAboveEdge({ top: -155, height: 549, previousHeight: 240,
      firstMeasurement: true, restoreAnchor: false, edge: 0 })).toBe(309)
  })

  it('leaves a turn that starts below the edge alone', () => {
    expect(transcriptGrowthAboveEdge({ top: 394, height: 453, previousHeight: 240,
      firstMeasurement: true, restoreAnchor: false, edge: 0 })).toBe(0)
  })

  it('judges later growth by the previous box instead of the new one', () => {
    expect(transcriptGrowthAboveEdge({ top: -100, height: 300, previousHeight: 50,
      firstMeasurement: false, restoreAnchor: false, edge: 0 })).toBe(250)
    expect(transcriptGrowthAboveEdge({ top: -40, height: 300, previousHeight: 100,
      firstMeasurement: false, restoreAnchor: false, edge: 0 })).toBe(0)
  })

  it('leaves the turn an exact view restore anchored to its remembered offset', () => {
    expect(transcriptGrowthAboveEdge({ top: -80, height: 1515, previousHeight: 240,
      firstMeasurement: true, restoreAnchor: true, edge: 0 })).toBe(0)
  })
})

describe('observeChatBottomLayout', () => {
  it('pins when the viewport shrinks before the next frame after resize observation', async () => {
    const element = {
      clientHeight: 625, scrollHeight: 626, scrollTop: 0, children: [] as unknown[],
      scrollTo: ({ top }: { top: number }) => { element.scrollTop = Math.min(top, element.scrollHeight - element.clientHeight) }
    }
    type FrameCallback = (time: number) => void
    let nextFrameId = 1
    let pending: Array<[number, FrameCallback]> = []
    const resizeObservers = new Set<(entries: unknown[]) => void>()
    class FakeResizeObserver {
      constructor(private readonly callback: (entries: unknown[]) => void) { resizeObservers.add(callback) }
      observe() {}
      unobserve() {}
      disconnect() { resizeObservers.delete(this.callback) }
    }
    class FakeMutationObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameCallback) => {
      const id = nextFrameId++
      pending.push([id, callback])
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { pending = pending.filter(([frameId]) => frameId !== id) })
    const renderFrame = async (): Promise<void> => {
      const current = pending.sort(([left], [right]) => left - right)
      pending = []
      for (const [, callback] of current) {
        callback(0)
        await Promise.resolve()
      }
      for (const observer of resizeObservers) observer([])
      await Promise.resolve()
    }
    const stop = observeChatBottomLayout(element as unknown as HTMLElement, () => true)
    try {
      element.clientHeight = 425
      let observed: { scrollTop: number; clientHeight: number; scrollHeight: number } | undefined
      const settled = new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const check = settled.then(() => {
        observed = { scrollTop: element.scrollTop, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight }
      })
      await renderFrame()
      await renderFrame()
      await check
      expect(observed).toEqual({ scrollTop: 201, clientHeight: 425, scrollHeight: 626 })
    } finally {
      stop?.()
      vi.unstubAllGlobals()
    }
  })
})
