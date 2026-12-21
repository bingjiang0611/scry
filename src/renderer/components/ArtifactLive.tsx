import { useEffect, useRef, useState } from 'react'
import type { ArtifactBounds, ArtifactRef, ArtifactSize } from '@shared/artifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'

const overlays = '.menu-surface,[role="dialog"],[aria-modal="true"],[role="listbox"]'

type LiveTarget =
  | (ArtifactRef & { size?: ArtifactSize; editorId?: never })
  | { conversationId: string; editorId: string; versionId?: never; frame?: never; size?: never }

// Native guest views sit above the renderer, including portals. Keep them off screen
// whenever a menu, dialog or another pane covers the preview.
export function ArtifactLive({ target }: { target: LiveTarget }) {
  const slot = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(true)
  const { conversationId, versionId, frame, size, editorId } = target
  const sizeWidth = size?.width
  const sizeHeight = size?.height
  useEffect(() => {
    const node = slot.current
    if (!node) return
    if (editorId && !window.scry?.editorShow) {
      setError(copy.upgrade)
      return
    }
    let token: string | undefined
    let last: ArtifactBounds | undefined
    let scheduled = 0
    let failed = false
    const hide = () => {
      if (!token) return
      void window.scry.artifactHide(token).catch(() => {})
      token = undefined
      last = undefined
    }
    const sync = () => {
      scheduled = 0
      if (failed) return
      const box = node.getBoundingClientRect()
      const x = Math.ceil(box.left), y = Math.ceil(box.top)
      const width = Math.floor(box.right) - x, height = Math.floor(box.bottom) - y
      if (document.hidden || width <= 0 || height <= 0 || x < 0 || y < 36 ||
          x + width > window.innerWidth || y + height > window.innerHeight ||
          Array.from(document.querySelectorAll(overlays)).some(overlay => overlay.getClientRects().length > 0)) {
        if (editorId && token) {
          if (last) void window.scry.artifactHide(token, true).catch(() => {})
          last = undefined
        } else hide()
        return
      }
      if (last && last.x === x && last.y === y && last.width === width && last.height === height) return
      const bounds = { x, y, width, height }
      const id = token ?? crypto.randomUUID()
      const request = token ? window.scry.artifactMove(id, bounds)
        : versionId !== undefined
          ? window.scry.artifactShow({ conversationId, versionId, ...(frame !== undefined ? { frame } : {}) }, id, bounds,
            sizeWidth !== undefined && sizeHeight !== undefined ? { width: sizeWidth, height: sizeHeight } : undefined)
          : window.scry.editorShow(conversationId, editorId, id, bounds)
      token = id
      last = bounds
      void request.then(() => { if (token === id) setLoading(false) }, reason => {
        if (token !== id) return
        failed = true
        hide()
        setError(ipcErrorMessage(reason))
      })
    }
    const schedule = () => { if (!scheduled) scheduled = requestAnimationFrame(sync) }
    const visibility = () => {
      if (!document.hidden) return schedule()
      cancelAnimationFrame(scheduled)
      sync()
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(node)
    const portals = new MutationObserver(records => {
      if (records.some(record => record.target === document.body || [...record.addedNodes, ...record.removedNodes].some(element =>
        element instanceof HTMLElement && (element.matches(overlays) || element.querySelector(overlays))))) schedule()
    })
    portals.observe(document.body, { childList: true, subtree: true })
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('resize', schedule)
    document.addEventListener('transitionend', schedule)
    schedule()
    return () => {
      cancelAnimationFrame(scheduled)
      resize.disconnect()
      portals.disconnect()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('transitionend', schedule)
      hide()
    }
  }, [conversationId, versionId, frame, sizeWidth, sizeHeight, editorId])
  return <div className="artifact-live" ref={slot} aria-label={editorId ? copy.editor : copy.live}>
    {error ? <Notice tone="bad" role="alert">{editorId ? copy.editorError(error) : copy.failed(error)}</Notice>
      : <DelayedSkeletonRows loading={loading} rows={4} label={editorId ? copy.openingEditor : copy.opening} />}
  </div>
}
