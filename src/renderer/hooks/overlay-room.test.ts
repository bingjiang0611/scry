import { describe, expect, it } from 'vitest'
import { OVERLAY_GUTTER, anchorInRoom, overlayInsets, overlayPadding, roomiestSide, type OverlayBand } from './overlay-room'

const band = (edge: 'top' | 'bottom', top: number, bottom: number, left = 0, right = 1200): OverlayBand =>
  ({ edge, top, bottom, left, right })

describe('initial hover card placement', () => {
  const room = { left: 16, top: 16, right: 784, bottom: 584 }
  const card = { width: 340, height: 161 }

  it('uses the vertical space when the focused row spans the window', () => {
    const row = { left: 0, right: 800, top: 207, bottom: 235 }
    expect(roomiestSide(row, room, card)).toBe('bottom')
    expect(roomiestSide(row, { ...room, bottom: 390 }, card)).toBe('top')
  })

  it('accounts for the card size when comparing space beside and below a trigger', () => {
    const trigger = { left: 24, right: 224, top: 100, bottom: 152 }
    expect(roomiestSide(trigger, room, card)).toBe('bottom')
    expect(roomiestSide(trigger, room, { width: 160, height: 80 })).toBe('right')
    expect(roomiestSide({ ...trigger, left: 672, right: 760 }, room, card)).toBe('left')
  })
})

describe('overlayInsets', () => {
  it('leaves the whole window when nothing is pinned', () => {
    expect(overlayInsets(800, [])).toEqual({ top: 0, bottom: 0 })
  })

  it('takes the sticky header off the top and the bottom bar off the bottom', () => {
    expect(overlayInsets(800, [band('top', 0, 60), band('bottom', 720, 800)])).toEqual({ top: 60, bottom: 80 })
  })

  it('ignores a bar that does not cross the overlay horizontal span', () => {
    // composer spans the main pane only; a sidebar menu may run to the window bottom
    const composer = band('bottom', 700, 800, 220, 1200)
    expect(overlayInsets(800, [composer], { left: 0, right: 220 })).toEqual({ top: 0, bottom: 0 })
    expect(overlayInsets(800, [composer], { left: 200, right: 400 })).toEqual({ top: 0, bottom: 100 })
  })

  it('counts a bar that only partly overlaps the span', () => {
    expect(overlayInsets(800, [band('top', 0, 60, 900, 1200)], { left: 800, right: 1000 })).toEqual({ top: 60, bottom: 0 })
  })

  it('never claims more room than the window', () => {
    expect(overlayInsets(300, [band('top', 0, 400)])).toEqual({ top: 300, bottom: 0 })
  })
})

describe('overlayPadding', () => {
  it('keeps 16px on every side plus the bars', () => {
    expect(overlayPadding({ top: 60, bottom: 80 })).toEqual({
      top: 60 + OVERLAY_GUTTER,
      right: OVERLAY_GUTTER,
      bottom: 80 + OVERLAY_GUTTER,
      left: OVERLAY_GUTTER
    })
  })
})

describe('anchorInRoom', () => {
  const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100 })

  it('keeps an overlay whose trigger is fully in the room', () => {
    expect(anchorInRoom(box(200, 240), { top: 60, bottom: 80 }, 800)).toBe(true)
  })

  it('hides once the trigger scrolls under the header', () => {
    expect(anchorInRoom(box(20, 58), { top: 60, bottom: 80 }, 800)).toBe(false)
  })

  it('hides once the trigger scrolls behind the bottom bar or off the window', () => {
    expect(anchorInRoom(box(760, 820), { top: 60, bottom: 80 }, 800)).toBe(false)
  })
})
