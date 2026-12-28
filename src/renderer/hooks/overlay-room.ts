/**
 * The room an overlay may occupy: the window itself, less any sticky header or fixed
 * bottom bar registered with `data-overlay-band`.
 *
 * A band only counts when it overlaps the overlay's horizontal span, so a menu in the
 * sidebar is not squeezed by the composer that only spans the main pane. Pure functions
 * so the rules can be checked without a DOM.
 */

export const OVERLAY_GUTTER = 16
export const OVERLAY_OFFSET = 8
export const OVERLAY_BAND = 'data-overlay-band'

export type OverlayEdge = 'top' | 'bottom'

export type OverlayBox = { top: number; right: number; bottom: number; left: number }

export type OverlayBand = OverlayBox & { edge: OverlayEdge }

export type OverlayInsets = { top: number; bottom: number }

/** Free space left on each side after placing the card. The gap is the same on all four sides. */
export function roomiestSide(anchor: OverlayBox, room: OverlayBox, size: { width: number; height: number }) {
  const left = anchor.left - room.left - size.width
  const right = room.right - anchor.right - size.width
  const top = anchor.top - room.top - size.height
  const bottom = room.bottom - anchor.bottom - size.height
  if (Math.max(top, bottom) >= Math.max(left, right)) return top >= bottom ? 'top' : 'bottom'
  return left >= right ? 'left' : 'right'
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Height taken off the room by each band that crosses the overlay's horizontal span. */
export function overlayInsets(
  viewportHeight: number,
  bands: readonly OverlayBand[],
  span?: { left: number; right: number } | null
): OverlayInsets {
  let top = 0
  let bottom = 0
  for (const band of bands) {
    if (span && (band.right <= span.left || band.left >= span.right)) continue
    if (band.edge === 'top') top = Math.max(top, clamp(band.bottom, 0, viewportHeight))
    else bottom = Math.max(bottom, clamp(viewportHeight - band.top, 0, viewportHeight))
  }
  return { top, bottom }
}

/** flip, shift and size share one padding: 16px inside the room on every side. */
export function overlayPadding(insets: OverlayInsets): { top: number; right: number; bottom: number; left: number } {
  return {
    top: insets.top + OVERLAY_GUTTER,
    right: OVERLAY_GUTTER,
    bottom: insets.bottom + OVERLAY_GUTTER,
    left: OVERLAY_GUTTER
  }
}

/** A trigger that scrolled under the header, or off the window, takes its overlay with it. */
export function anchorInRoom(anchor: OverlayBox, insets: OverlayInsets, viewportHeight: number): boolean {
  return anchor.top >= insets.top && anchor.bottom <= viewportHeight - insets.bottom
}

export function measureOverlayBands(root: ParentNode = document): OverlayBand[] {
  const bands: OverlayBand[] = []
  for (const element of root.querySelectorAll(`[${OVERLAY_BAND}]`)) {
    const edge = element.getAttribute(OVERLAY_BAND)
    if (edge !== 'top' && edge !== 'bottom') continue
    // display:none and detached nodes report no client rect; they take no room.
    if (!element.getClientRects().length) continue
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    bands.push({ edge, top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left })
  }
  return bands
}
