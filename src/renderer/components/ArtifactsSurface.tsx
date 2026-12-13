import { useEffect, useMemo, useState } from 'react'
import type { ArtifactVersion } from '@shared/artifacts'
import type { useArtifacts } from '../hooks/useArtifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { Button } from './primitives/Button'
import { IconButton } from './primitives/IconButton'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { ArtifactLive } from './ArtifactLive'
import { ArtifactCreate } from './ArtifactCreate'
import { ArtifactReader } from './ArtifactReader'
import { ArtifactBoard } from './ArtifactBoard'
import './artifacts.css'

interface Props {
  conversationId: string
  catalog: ReturnType<typeof useArtifacts>
  onReference: (reference: string) => void
}

export interface ArtifactSelection {
  artifactId: string
  versionId?: string
}

export function artifactSelection(versions: ArtifactVersion[], selected?: ArtifactSelection) {
  const items = new Map<string, ArtifactVersion>()
  for (const item of versions) if (!items.has(item.artifactId)) items.set(item.artifactId, item)
  const current = (selected && items.get(selected.artifactId)) ?? versions[0]
  const history = current ? versions.filter(item => item.artifactId === current.artifactId) : []
  const version = history.find(item => item.versionId === selected?.versionId) ?? current
  return { items: [...items.values()], history, version }
}

export function ArtifactsSurface({ conversationId, catalog, onReference }: Props) {
  const { versions, editors = [], refresh, adding, add, added, error } = catalog
  const [selection, select] = useState<ArtifactSelection | { editorId: string }>()
  useEffect(() => {
    if (added) select({ artifactId: added.artifactId })
  }, [added])
  const editor = selection && 'editorId' in selection ? editors.find(item => item.id === selection.editorId) : undefined
  const snapshot = selection && 'artifactId' in selection ? selection : undefined
  const { items, history, version } = useMemo(() => artifactSelection(versions ?? [], snapshot), [versions, snapshot])
  const choose = (value: string) => select(value.startsWith('editor:')
    ? { editorId: value.slice('editor:'.length) }
    : { artifactId: value })
  let content
  if (editor) {
    content = <ArtifactLive key={editor.id} target={{ conversationId, editorId: editor.id }} />
  } else if (version) {
    content = version.kind === 'markdown' || version.kind === 'image'
      ? <ArtifactReader key={version.versionId} conversationId={conversationId} item={version} onReference={onReference} />
      : <ArtifactBoard key={version.versionId} conversationId={conversationId} item={version} onReference={onReference} />
  } else if (editors.length) {
    content = <div className="artifact-document">
      <h2>{copy.editors}</h2>
      {editors.map(item => <div key={item.id}>
        <Button variant="quiet" className="artifact-reopen" title={item.title} onClick={() => select({ editorId: item.id })}>
          <Icon name="edit" /><span>{copy.editorLabel(item.title, item.kind)}</span>
        </Button>
      </div>)}
    </div>
  } else if (!error) {
    content = versions
      ? <EmptyState size="page" picture="box" title={copy.empty} description={copy.emptyDetail}
          actions={[{ label: copy.add, intent: 'primary', busy: adding, onClick: () => void add() }]} />
      : <DelayedSkeletonRows loading rows={4} label={copy.loading} />
  }
  return (
    <div className="artifacts">
      <div className="artifact-toolbar">
        {version || editors.length ? <>
          <select className="artifact-name" aria-label={copy.title} title={editor?.title ?? version?.title}
            value={editor ? `editor:${editor.id}` : version?.artifactId ?? ''}
            onChange={event => choose(event.target.value)}>
            {!version && <option disabled value="">{copy.choose}</option>}
            {editors.length > 0 && <optgroup label={copy.editors}>
              {editors.map(item => <option key={item.id} value={`editor:${item.id}`}>{copy.editorLabel(item.title, item.kind)}</option>)}
            </optgroup>}
            {items.length > 0 && <optgroup label={copy.snapshots}>
              {items.map(item => <option key={item.artifactId} value={item.artifactId}>{item.title}{item.title !== copy.kind[item.kind] && ` · ${copy.kind[item.kind]}`}</option>)}
            </optgroup>}
          </select>
          {editor && <IconButton label={copy.closeEditor} onClick={() => select(undefined)}><Icon name="x" /></IconButton>}
          {!editor && version && history.length > 1 && (
            <select className="artifact-history" title={new Date(version.createdAt).toLocaleString()} aria-label={copy.version} value={version.versionId}
              onChange={event => select({ artifactId: version.artifactId, ...(event.target.value !== history[0]?.versionId ? { versionId: event.target.value } : {}) })}>
              {history.map((entry, i) => <option key={entry.versionId} value={entry.versionId}>
                {i === 0 ? copy.latest : new Date(entry.createdAt).toLocaleString()}
              </option>)}
            </select>
          )}
        </> : <span className="artifact-name">{copy.label}</span>}
        <IconButton label={copy.refresh} onClick={() => void refresh()}><Icon name="refresh" /></IconButton>
        <IconButton label={copy.add} disabled={adding} onClick={() => void add()}><Icon name="plus" /></IconButton>
        <ArtifactCreate conversationId={conversationId} onCreated={item => {
          select({ editorId: item.id })
          void refresh()
        }} />
      </div>
      {error && <Notice role="alert" tone="bad" layout="strip" size="sm" action={<Button size="sm" onClick={() => void refresh()}>{copy.refresh}</Button>}>{error}</Notice>}
      {content}
    </div>
  )
}
