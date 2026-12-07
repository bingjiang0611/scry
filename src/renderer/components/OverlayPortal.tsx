import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * Overlays belonging to the window, not to a pane: every anchored menu, picker panel and
 * tooltip renders here so an `overflow` ancestor cannot clip it.
 *
 * The node-only unit harness renders without a document; there the children stay inline.
 */
export function OverlayPortal({ children }: { children: ReactNode }) {
  return typeof document === 'undefined' ? <>{children}</> : createPortal(<>{children}</>, document.body)
}