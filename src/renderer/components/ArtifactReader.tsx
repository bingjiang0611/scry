import { useEffect, useRef, useState } from 'react'
import type { ArtifactVersion } from '@shared/artifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { Notice } from './primitives/Notice'
import { Segmented } from './primitives/Segmented'
import Markdown from './MarkdownImpl'
import { ArtifactBoard } from './ArtifactBoard'

type Props = {
  conversationId: string
  item: ArtifactVersion
  onReference: (reference: string) => void
}

export function ArtifactReader(props: Props) {
  const { conversationId, item } = props
  const [error, setError] = useState<string>()
  const [text, setText] = useState<string>()
  const [image, setImage] = useState<HTMLImageElement>()
  useEffect(() => {
    let disposed = false
    async function read(): Promise<void> {
      const data = await window.scry.artifactRead({ conversationId, versionId: item.versionId })
      if (disposed) return
      if (item.kind === 'image') {
        const img = new Image()
        img.src = data
        await img.decode().catch(() => { throw new Error(copy.invalidImage) })
        if (!disposed) setImage(img)
      } else setText(data)
    }
    void read().catch(reason => { if (!disposed) setError(ipcErrorMessage(reason)) })
    return () => { disposed = true }
  }, [conversationId, item.versionId, item.kind])
  if (error) return <Notice role="alert" tone="bad">{copy.failed(error)}</Notice>
  if (image) return <ArtifactBoard {...props} image={image} />
  if (text !== undefined) return <ArtifactDocument text={text} />
  return <DelayedSkeletonRows loading rows={5} label={copy.loading} />
}

export function ArtifactDocument({ text }: { text: string }) {
  const [mode, setMode] = useState<'read' | 'source'>('read')
  const article = useRef<HTMLElement>(null)
  const [headings, setHeadings] = useState<HTMLElement[]>([])
  useEffect(() => {
    setHeadings(Array.from(article.current?.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6') ?? []))
  }, [mode, text])
  return <>
    <div className="artifact-toolbar">
      <Segmented label={copy.mode} options={[{ value: 'read', label: copy.read }, { value: 'source', label: copy.source }]} value={mode} onChange={setMode} />
      {mode === 'read' && headings.length > 0 && (
        <select aria-label={copy.outline} value="" onChange={event => headings[Number(event.target.value)]?.scrollIntoView({ block: 'start' })}>
          <option value="" disabled>{copy.outline}</option>
          {headings.map((heading, i) => <option key={i} value={i}>{heading.textContent}</option>)}
        </select>
      )}
    </div>
    {mode === 'read'
      ? <article ref={article} className="artifact-document md"><Markdown>{text}</Markdown></article>
      : <pre className="artifact-source">{text}</pre>}
  </>
}
