import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { ArtifactCapture, ArtifactFrame, ArtifactRef, ArtifactSize, ArtifactVersion } from '@shared/artifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { Icon } from './primitives/Icon'
import { IconButton } from './primitives/IconButton'
import { Button } from './primitives/Button'
import { Segmented } from './primitives/Segmented'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { ArtifactLive } from './ArtifactLive'

type Props = {
  conversationId: string
  item: ArtifactVersion
  image?: HTMLImageElement
  onReference: (reference: string) => void
}

type ArtifactTarget = ArtifactRef & { size?: ArtifactSize }

const devices = [
  { title: copy.desktop, width: 1440, height: 900 },
  { title: copy.mobile, width: 390, height: 844 }
]

export function artifactScale(frames: ArtifactSize[], viewport: ArtifactSize): number {
  const width = frames.reduce((sum, frame) => sum + frame.width, 0)
  const height = Math.max(...frames.map(frame => frame.height))
  return Math.min(1, Math.max(1, viewport.width - 32 - (frames.length - 1) * 16) / width,
    Math.max(1, viewport.height - 64) / height)
}

export function ArtifactBoard({ conversationId, item, image, onReference }: Props) {
  const [index, setIndex] = useState(item.kind === 'design' && item.frames.length > 1 ? -1 : 0)
  const [mode, setMode] = useState<'static' | 'live'>(item.kind === 'html' ? 'live' : 'static')
  const [zoom, setZoom] = useState<number>()
  const [selection, setSelection] = useState(false)
  const [viewport, setViewport] = useState<ArtifactSize>({ width: 0, height: 0 })
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number }>()
  const live = mode === 'live'

  useEffect(() => {
    if (!canvas.current) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setViewport({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [live])

  const frames = item.kind === 'design' ? item.frames : image
    ? [{ path: item.path, title: item.title, width: image.naturalWidth, height: image.naturalHeight }]
    : devices.map(device => ({ ...device, path: item.path }))
  const visible = frames.map((frame, i) => ({ frame, i })).filter(({ i }) => index === -1 || i === index)
  const fit = artifactScale(visible.map(({ frame }) => frame), viewport)
  const scale = zoom ?? fit
  const target = (i: number): ArtifactTarget => ({
    conversationId, versionId: item.versionId,
    ...(item.kind === 'design' ? { frame: i }
      : item.kind === 'html' ? { size: { width: devices[i].width, height: devices[i].height } } : {})
  })
  const pan = (event: PointerEvent<HTMLDivElement>) => {
    if (selection || event.button !== 0) return
    const node = event.currentTarget
    node.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX + node.scrollLeft, y: event.clientY + node.scrollTop }
  }
  return <>
    <div className="artifact-toolbar">
      {!image && <Segmented<'static' | 'live'> label={copy.mode} options={[
        { value: 'static', label: copy.preview }, { value: 'live', label: copy.interactive, title: copy.liveHint }
      ]} value={mode} onChange={value => {
        setSelection(false)
        if (value === 'live' && index === -1) setIndex(0)
        setMode(value)
      }} />}
      {!image && (!live || item.kind !== 'markdown') && <select aria-label={item.kind === 'design' ? copy.frame : copy.size}
        value={index} onChange={event => { setIndex(Number(event.target.value)); setZoom(undefined) }}>
        {!live && item.kind === 'design' && frames.length > 1 && <option value={-1}>{copy.allFrames}</option>}
        {frames.map((frame, i) => <option key={i} value={i}>{frame.title}{(!live || item.kind === 'html') && ` · ${frame.width}×${frame.height}`}</option>)}
      </select>}
      {!live && <div className="artifact-zoom">
        <IconButton label={copy.zoomOut} size="sm" disabled={scale <= 0.01} onClick={() => setZoom(Math.max(0.01, scale / 1.25))}><Icon name="minus" /></IconButton>
        <Button size="sm" variant="quiet" title={copy.original} onClick={() => setZoom(1)}>{Math.round(scale * 100)}%</Button>
        <IconButton label={copy.zoomIn} size="sm" disabled={scale >= 4} onClick={() => setZoom(Math.min(4, scale * 1.25))}><Icon name="plus" /></IconButton>
        <IconButton label={copy.fit} size="sm" onClick={() => setZoom(undefined)}><Icon name="expand" /></IconButton>
        <IconButton label={copy.select} size="sm" active={selection} aria-pressed={selection} onClick={() => setSelection(!selection)}><Icon name="message" /></IconButton>
      </div>}
    </div>
    {live ? <ArtifactLive key={index} target={target(index)} /> : <>
      {selection && <Notice size="sm" layout="strip">{copy.selecting}</Notice>}
      <div ref={canvas} className="artifact-canvas" data-selecting={selection} onPointerDown={pan}
        onPointerMove={event => {
          if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.scrollTo(drag.current.x - event.clientX, drag.current.y - event.clientY)
          }
        }} onLostPointerCapture={() => { drag.current = undefined }}>
        <div className="artifact-frames">
          {visible.map(({ frame, i }) => <BoardFrame key={i} target={target(i)} frame={frame}
            image={image?.src} scale={scale} selecting={selection}
            onReference={text => { setSelection(false); onReference(text) }} />)}
        </div>
      </div>
    </>}
  </>
}

type Point = { x: number; y: number }

export function selectionBounds(start: Point, end: Point) {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x) + 1, height: Math.abs(start.y - end.y) + 1 }
}

function BoardFrame({ target, frame, image, scale, selecting, onReference }: {
  target: ArtifactRef
  frame: ArtifactFrame
  image: string | undefined
  scale: number
  selecting: boolean
  onReference: (text: string) => void
}) {
  const [capture, setCapture] = useState<ArtifactCapture>()
  const src = image ?? capture?.src
  const [error, setError] = useState<string>()
  const [bounds, setBounds] = useState<ReturnType<typeof selectionBounds>>()
  const origin = useRef<Point>()
  const { width, height } = frame
  const { conversationId, versionId, frame: index } = target
  useEffect(() => {
    if (image) return
    let disposed = false
    void window.scry.artifactCapture({ conversationId, versionId, ...(index !== undefined ? { frame: index } : {}) }, { width, height }).then(
      result => { if (!disposed) setCapture(result) },
      reason => { if (!disposed) setError(ipcErrorMessage(reason)) }
    )
    return () => { disposed = true }
  }, [image, conversationId, versionId, index, width, height])
  useEffect(() => {
    setBounds(undefined)
    origin.current = undefined
  }, [selecting])
  const point = (event: PointerEvent<HTMLDivElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(width - 1, Math.floor((event.clientX - box.left) * width / box.width))),
      y: Math.max(0, Math.min(height - 1, Math.floor((event.clientY - box.top) * height / box.height)))
    }
  }
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    if (!origin.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const area = selectionBounds(origin.current, point(event))
    origin.current = undefined
    setBounds(area)
    const matches = new Set(capture?.hits.filter(({ x, y }) =>
      x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height
    ).map(hit => hit.selector))
    const selector = matches.size === 1 ? [...matches][0] : undefined
    onReference(copy.feedback(frame.path, frame.title, `${width}×${height}`,
      `x=${area.x} y=${area.y} w=${area.width} h=${area.height}`, selector))
  }
  return <div className="artifact-frame" style={{ width: width * scale }}>
    <div className="artifact-caption" title={frame.title}>{frame.title} · {width}×{height}</div>
    {error && <Notice tone="bad" role="alert" size="sm">{copy.failed(error)}</Notice>}
    <div className="artifact-frame-body" style={{ height: height * scale }}
      onPointerDown={event => {
        if (!selecting || !src || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        origin.current = point(event)
        setBounds(undefined)
        setError(undefined)
      }}
      onPointerMove={event => {
        if (origin.current && event.currentTarget.hasPointerCapture(event.pointerId)) setBounds(selectionBounds(origin.current, point(event)))
      }}
      onPointerCancel={() => { origin.current = undefined; setBounds(undefined) }}
      onPointerUp={finish}>
      {src ? <img alt={frame.title} draggable={false} src={src} /> : <DelayedSkeletonRows loading={!error} rows={3} label={copy.loading} />}
      {bounds && <span className="artifact-selection" style={{
        left: bounds.x * scale, top: bounds.y * scale, width: bounds.width * scale, height: bounds.height * scale
      }} />}
    </div>
  </div>
}
