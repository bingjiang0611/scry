import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import { CutText } from './CutText'
import { TOOLTIP_HOVER_DELAY_MS, noteTooltipShown, resetTooltipMemory, tooltipHoverDelay } from './Tooltip'

describe('CutText', () => {
  it('renders a middle cut that keeps the tail whole and the full value for screen readers', () => {
    const html = renderToStaticMarkup(<CutText text="INV-2026-10-0425" mode="middle" className="inv-id" />)
    expect(html).toContain('data-truncate="middle"')
    expect(html).toContain('class="inv-id"')
    expect(html).toContain('<span data-mid="head" aria-hidden="true">INV-2026</span>')
    expect(html).toContain('<span data-mid="tail" aria-hidden="true">-10-0425</span>')
    expect(html).toContain('<span class="visually-hidden">INV-2026-10-0425</span>')
  })

  it('hides the middle marker until the head is actually clipped', () => {
    const html = renderToStaticMarkup(<CutText text="INV-2026-10-0425" mode="middle" />)
    expect(html).not.toContain('data-cut')
    expect(html).toContain('<span data-mid="mark" aria-hidden="true">…</span>')
  })

  it('renders an end cut as plain text for the shared ellipsis rule', () => {
    const html = renderToStaticMarkup(<CutText text="A description" />)
    expect(html).toContain('data-truncate=""')
    expect(html).toContain('A description')
    expect(html).not.toContain('data-mid')
  })

  it('marks itself so the native title helper does not add a competing tooltip', () => {
    expect(renderToStaticMarkup(<CutText text="anything" />)).toContain('data-tooltip="own"')
  })

  it('shows no tooltip while the text fits', () => {
    expect(renderToStaticMarkup(<CutText text="anything" mode="middle" />)).not.toContain('role="tooltip"')
  })

  it('falls back to an end cut when the value is too short to split', () => {
    // A middle cut with an empty tail would only hide the end of the value.
    const html = renderToStaticMarkup(<CutText text="scry" mode="middle" className="proj" />)
    expect(html).toContain('data-truncate=""')
    expect(html).not.toContain('data-mid')
    expect(html).toContain('>scry<')
  })
})

describe('tooltip timing', () => {
  beforeEach(() => resetTooltipMemory())

  it('waits on the first hover, then opens at once while the reader moves along a list', () => {
    expect(tooltipHoverDelay(1_000)).toBe(TOOLTIP_HOVER_DELAY_MS)
    noteTooltipShown(2_000)
    expect(tooltipHoverDelay(2_100)).toBe(0)
    expect(tooltipHoverDelay(3_600)).toBe(TOOLTIP_HOVER_DELAY_MS)
  })
})