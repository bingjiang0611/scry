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
  const { versions, refresh, adding, add, added, error } = catalog
  const [selection, select] = useState<ArtifactSelection>()
  useEffect(() => {
    if (added) select({ artifactId: added.artifactId })
  }, [added])
  const { items, history, version } = useMemo(() => artifactSelection(versions ?? [], selection), [versions, selection])
  return (
    <div className="artifacts">
      <div className="artifact-toolbar">
        {version ? <>
          <select className="artifact-name" aria-label={copy.title} title={version.title} value={version.artifactId}
            onChange={event => select({ artifactId: event.target.value })}>
            {items.map(item => <option key={item.artifactId} value={item.artifactId}>{item.title}{item.title !== copy.kind[item.kind] && ` · ${copy.kind[item.kind]}`}</option>)}
          </select>
          {history.length > 1 && (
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
      </div>
      {error && <Notice role="alert" tone="bad" layout="strip" size="sm" action={<Button size="sm" onClick={() => void refresh()}>{copy.refresh}</Button>}>{error}</Notice>}
      {version
        ? version.kind === 'markdown' || version.kind === 'image'
          ? <ArtifactReader key={version.versionId} conversationId={conversationId} item={version} onReference={onReference} />
          : <ArtifactBoard key={version.versionId} conversationId={conversationId} item={version} onReference={onReference} />
        : !error && (versions
          ? <EmptyState size="page" picture="box" title={copy.empty} description={copy.emptyDetail}
              actions={[{ label: copy.add, intent: 'primary', busy: adding, onClick: () => void add() }]} />
          : <DelayedSkeletonRows loading rows={4} label={copy.loading} />)}
    </div>
  )
}
