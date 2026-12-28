import { useEffect, useId, useRef, useState } from 'react'
import type { ScRepository } from '@shared/source-control'
import type { WorktreeSnapshotEntry } from '@shared/worktree-snapshot'
import type { WorktreeOverview, WorktreeSnapshotRequest, WorktreeToolsApi } from '@shared/worktree-tools'
import type { WorkspacePrepareProgress } from '@shared/workspace-selection'
import { MODAL_COPY } from '../constants/copy'
import { dependencySummary, worktreeCopy as copy } from '../constants/worktree-copy'
import { DependencySwitch } from './DependencyReuse'
import { ModalFrame, requestModalClose } from './ModalFrame'
import { WorktreeSetupCard } from './WorktreeSetupCard'
import { Button } from './primitives/Button'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { Notice } from './primitives/Notice'
import { BusyLabel } from './primitives/BusyLabel'
import { Icon } from './primitives/Icon'
import './worktree-tools.css'

interface Props {
  api: WorktreeToolsApi
  repo: ScRepository
  disabled: boolean
  refresh: () => Promise<void>
}

type Choice = { action: 'restore' | 'delete' | 'fork'; snapshot: WorktreeSnapshotEntry; revision: string }

function SnapshotRow({ entry, busy, compatible, choose }: {
  entry: WorktreeSnapshotEntry
  busy: boolean
  compatible: boolean
  choose: (action: Choice['action']) => void
}) {
  const readable = !('unreadable' in entry)
  return <li className="worktree-snapshot" data-snapshot-id={entry.id} data-snapshot-unreadable={!readable || undefined}>
    <div className="worktree-snapshot-label">
      <strong>{copy.snapshotDate(entry)}</strong>
      {readable && entry.automatic && <span className="badge">{copy.automatic}</span>}
      <small>{copy.snapshotMeta(entry)}</small>
    </div>
    <div className="worktree-row-actions">
      {readable && <>
        <Button size="sm" data-snapshot-restore disabled={busy || !compatible}
          title={compatible ? copy.restoreHint : copy.incompatible} onClick={() => choose('restore')}>{copy.restore}</Button>
        <Button size="sm" data-snapshot-fork disabled={busy} onClick={() => choose('fork')}>{copy.fork}</Button>
      </>}
      <Button size="sm" variant="quiet" data-snapshot-delete disabled={busy} onClick={() => choose('delete')}>{copy.remove}</Button>
    </div>
  </li>
}

function WorktreeDialog({ api, repo, disabled, refresh, close }: Props & { close: () => void }) {
  const title = useId()
  const [data, setData] = useState<WorktreeOverview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [choice, setChoice] = useState<Choice>()
  const [branch, setBranch] = useState('')
  const [progress, setProgress] = useState<WorkspacePrepareProgress>()
  const [cancelling, setCancelling] = useState(false)
  const current = useRef<string>()
  const mounted = useRef(true)
  const repositoryId = repo.id

  useEffect(() => {
    mounted.current = true
    let active = true
    void api.read({ repositoryId }).then(
      result => { if (active) setData(result) },
      reason => { if (active) setError(copy.fail(reason)) }
    )
    const unsubscribe = window.scry?.onWorkspaceProgress?.(next => {
      if (next.operationId === current.current && next.repositoryId === repositoryId) setProgress(next)
    })
    return () => { active = false; mounted.current = false; unsubscribe?.() }
  }, [api, repositoryId])

  const operate = async (run: (operationId: string) => Promise<string>) => {
    if (current.current || disabled) return
    setError('')
    setNotice('')
    const id = crypto.randomUUID()
    current.current = id
    setBusy(true)
    try {
      const message = await run(id)
      if (mounted.current) { setNotice(message); setChoice(undefined) }
    } catch (reason) {
      if (mounted.current) { setError(copy.fail(reason)); setChoice(undefined) }
    } finally {
      if (mounted.current) {
        try {
          const [next] = await Promise.all([api.read({ repositoryId }), refresh()])
          if (mounted.current) setData(next)
        } catch (reason) {
          if (mounted.current) { setData(undefined); setError(previous => previous || copy.fail(reason)) }
        }
        if (mounted.current) { setBusy(false); setProgress(undefined); setCancelling(false) }
      }
      current.current = undefined
    }
  }

  const save = () => operate(async operationId => {
    await api.snapshot({ action: 'save', repositoryId, operationId, expectedRevision: repo.revision })
    return copy.saved
  })
  const choose = (snapshot: WorktreeSnapshotEntry, action: Choice['action']) => {
    setError('')
    setNotice('')
    setBranch('')
    setChoice({ snapshot, action, revision: repo.revision })
  }
  const confirm = (selected: Choice) => operate(async operationId => {
    if (selected.revision !== repo.revision) throw new Error(copy.conflict)
    const base = { repositoryId, expectedRevision: selected.revision, operationId, snapshotId: selected.snapshot.id }
    const request: WorktreeSnapshotRequest = selected.action === 'fork'
      ? { ...base, action: 'fork', branch: branch.trim() }
      : { ...base, action: selected.action }
    const result = await api.snapshot(request)
    if (result.action === 'fork') return copy.forkDone(branch.trim(), result.workspace.dependencies)
    return result.action === 'restore' ? copy.restored : copy.removed
  })
  const cancelFork = () => {
    if (!current.current) return
    setCancelling(true)
    void window.scry.workspaceSelection.cancelStart({ repositoryId, operationId: current.current }).then(
      accepted => { if (!accepted) setCancelling(false) },
      reason => { setCancelling(false); setError(copy.fail(reason)) }
    )
  }
  const locked = disabled || busy
  const settings = data?.settings
  const confirmation = choice && {
    fork: [copy.fork, copy.forkHint],
    delete: [copy.deleteConfirm, copy.deleteHint],
    restore: [copy.restoreConfirm, copy.restoreHint]
  }[choice.action]

  return <ModalFrame className="worktree-tools-dialog" labelledBy={title} closeDisabled={busy} onClose={close}>
    <div className="modal-head">
      <b id={title}>{copy.title}</b>
      <ModalCloseButton aria-label={MODAL_COPY.close} disabled={busy} onClick={() => requestModalClose()} />
    </div>
    <div className="modal-body worktree-tools-body" aria-busy={busy}>
      <div className="worktree-current"><Icon name="branch" /><strong>{repo.branch || repo.head?.slice(0, 8) || copy.entry}</strong></div>
      {notice && <Notice size="sm" role="status" data-worktree-notice>{notice}</Notice>}
      {error && <Notice size="sm" role="alert" tone="bad"
        action={<Button size="sm" disabled={busy} onClick={() => void operate(async () => '')}>{copy.refresh}</Button>}>{error}</Notice>}
      {progress && busy && <WorktreeSetupCard progress={progress} onCancel={cancelFork} cancelling={cancelling} />}
      {!data && !error && <p role="status">{copy.loading}</p>}
      {choice && confirmation ? <>
        <strong>{confirmation[0]}</strong>
        <div className="worktree-snapshot-label">
          <span>{copy.snapshotDate(choice.snapshot)}</span>
          <small>{copy.snapshotMeta(choice.snapshot)}</small>
        </div>
        <p>{confirmation[1]}</p>
        {choice.action === 'fork' && <label className="worktree-field">{copy.branch}
          <input autoFocus data-snapshot-branch value={branch} maxLength={240} disabled={busy}
            onChange={event => setBranch(event.target.value)} />
        </label>}
        <div className="worktree-confirm">
          <Button data-snapshot-cancel disabled={busy} onClick={() => setChoice(undefined)}>{copy.cancel}</Button>
          <Button data-snapshot-confirm disabled={locked || (choice.action === 'fork' && !branch.trim())}
            variant={choice.action === 'fork' ? 'primary' : 'danger'} onClick={() => void confirm(choice)}>
            <BusyLabel busy={busy}>{confirmation[0]}</BusyLabel>
          </Button>
        </div>
      </> : data && settings && <>
        <div className="worktree-preference">
          <div>
            <DependencySwitch enabled={settings.enabled} disabled={locked} onChange={enabled => void operate(async () => {
              await api.configure({ repositoryId, action: 'reuse', enabled })
              return ''
            })} />
            {settings.preferenceUnavailable && <small>{copy.preferenceUnavailable}</small>}
            <small>{settings.cacheUnavailable ? copy.cacheUnavailable : settings.cachedAt !== null && settings.bytes !== null
              ? copy.cache(settings.bytes, settings.cachedAt) : copy.emptyCache}</small>
          </div>
          <Button data-dependency-clear size="sm" variant="quiet" disabled={locked || (!settings.cacheUnavailable && settings.cachedAt === null)}
            title={copy.clearHint} onClick={() => void operate(async () => {
              await api.configure({ repositoryId, action: 'clear' })
              return copy.cleared
            })}>{copy.clear}</Button>
        </div>
        {data.dependencies && <small>{dependencySummary(data.dependencies)}</small>}
        <div className="worktree-snapshot-title">
          <strong title={copy.snapshotHint}>{copy.snapshots}</strong>
          <Button data-snapshot-save size="sm" disabled={locked || !repo.head || data.snapshotsUnavailable} title={repo.head ? copy.snapshotHint : copy.noHead}
            onClick={() => void save()}><Icon name="plus" />{copy.save}</Button>
        </div>
        {data.snapshotsUnavailable ? <Notice tone="warn" size="sm" role="alert"
          action={<Button size="sm" disabled={busy} onClick={() => void operate(async () => '')}>{copy.refresh}</Button>}>
          {copy.snapshotsUnavailable}
        </Notice> : data.snapshots.length ? <ul className="worktree-snapshot-list">
          {data.snapshots.map(entry => <SnapshotRow key={entry.id} entry={entry} busy={locked}
            compatible={!('unreadable' in entry) && entry.head === repo.head && entry.branch === repo.branch}
            choose={action => choose(entry, action)} />)}
        </ul> : <p className="worktree-empty">{copy.empty}</p>}
      </>}
    </div>
  </ModalFrame>
}

export function WorktreeTools(props: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" data-worktree-tools title={copy.title} disabled={props.disabled}
      onClick={() => setOpen(true)}>{copy.entry}</Button>
    {open && <WorktreeDialog {...props} close={() => setOpen(false)} />}
  </>
}
