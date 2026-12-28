import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ScDiff, ScMutation, ScOperation, ScRead, ScRepository } from '@shared/source-control'
import { basename } from '../format'
import { commitFiles, isStaged, nextGitAction, type ScDelivery } from '../source-control-workflow'
import { ModalFrame, requestModalClose } from './Modals'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY } from '../constants/copy'
import { Patch } from './SourceControlPatch'
import { GithubPullRequestPanel } from './GithubPullRequestPanel'
import { defaultSourceControlApi, type SourceControlApi } from '../workbench-api'
import { SourceControlCommitDialog } from './SourceControlCommitDialog'
import '../source-control.css'
import { useDelayedFlag } from '../hooks/useDelayedFlag'
import { BusyLabel } from './primitives/BusyLabel'

import { SourceControlOperations } from './SourceControlOperations'
import { SourceControlFileRow } from './SourceControlFileRow'
import { SourceControlTransportDialog } from './SourceControlTransportDialog'
import { SourceControlRepositoryDialog } from './SourceControlRepositoryDialog'
import { WorktreeTools } from './WorktreeTools'
import { sourceControlActionNames as actionNames, sourceControlStatusNames as statusNames, sourceControlOperationCopy, sourceControlFileCopy } from '../constants/source-control-copy'
import { Notice } from './primitives/Notice'
import { IconButton } from './primitives/IconButton'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { Tabs } from './primitives/Tabs'
import { Segmented } from './primitives/Segmented'
import { EmptyState } from './primitives/EmptyState'
import { DelayedSkeletonRows } from './primitives/Skeleton'

// The last read of each repository, so returning to this tab shows what was known
// instead of a cold load. Keyed by the API (this machine or one remote host) and cwd,
// so the same path on another machine is never shown as this one. Bounded per API, and
// always shown as an earlier read: writes stay locked until a fresh read lands.
const LAST_READ_LIMIT = 8
type LastRead = { state: ScRead<ScRepository>; operations: ScOperation[]; at: number }
const lastReadsByApi = new WeakMap<SourceControlApi, Map<string, LastRead>>()
function lastRead(api: SourceControlApi, cwd: string): LastRead | undefined {
  return lastReadsByApi.get(api)?.get(cwd)
}
function rememberRead(api: SourceControlApi, cwd: string, state: ScRead<ScRepository>, operations: ScOperation[]): void {
  const reads = lastReadsByApi.get(api) ?? new Map<string, LastRead>()
  lastReadsByApi.set(api, reads)
  reads.delete(cwd)
  reads.set(cwd, { state, operations, at: Date.now() })
  while (reads.size > LAST_READ_LIMIT) reads.delete(reads.keys().next().value as string)
}
const LONG_WAIT_MS = 10_000
const readTime = (at: number): string => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

export function SourceControlPanel({ cwd, active, api: injectedApi }: { cwd: string; active: boolean; api?: SourceControlApi }) {
  const api = useMemo(() => injectedApi ?? defaultSourceControlApi, [injectedApi])
  const [state, setState] = useState<ScRead<ScRepository> | null>(() => lastRead(api, cwd)?.state ?? null)
  // Set while the panel shows an earlier read of this cwd; cleared by the first fresh read.
  const [cachedAt, setCachedAt] = useState<number | null>(() => lastRead(api, cwd)?.at ?? null)
  const [freshReadFailed, setFreshReadFailed] = useState(false)
  const staleRef = useRef(cachedAt !== null)
  staleRef.current = cachedAt !== null
  const [refreshing, setRefreshing] = useState(false)
  const [tab, setTab] = useState<'changes' | 'pr' | 'operations'>('changes')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [runningAction, setRunningAction] = useState<ScMutation['action'] | null>(null)
  const busyRef = useRef(false)
  const runningOperation = useRef<{ repositoryId: string; operationId: string } | null>(null)
  const [cancelState, setCancelState] = useState<'idle' | 'requested' | 'unavailable'>('idle')
  const alive = useRef(true)
  const epoch = useRef(0)
  const currentCwd = useRef(cwd)
  currentCwd.current = cwd
  const diffEpoch = useRef(0)
  const backToFiles = useRef<HTMLButtonElement>(null)
  const [operations, setOperations] = useState<ScOperation[]>(() => lastRead(api, cwd)?.operations ?? [])
  const [selection, setSelection] = useState<{ path: string; staged: boolean } | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [diff, setDiff] = useState<ScRead<ScDiff> | null>(null)
  const [message, setMessage] = useState('')
  const [messageHead, setMessageHead] = useState<string | null>(null)
  const messageQueue = useRef(Promise.resolve())
  const messageVersion = useRef(0)
  const [remote, setRemote] = useState('')
  const [delivery, setDelivery] = useState<ScDelivery | null>(null)
  const [commitTitle, setCommitTitle] = useState('')
  const [commitOpen, setCommitOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [transport, setTransport] = useState<'push' | 'fetch' | null>(null)
  const [confirmation, setConfirmation] = useState<{
    title: string
    detail: string
    run: () => Promise<void>
    blocker?: string | null
  } | null>(null)
  const dialogId = useId()
  const repo = state?.status === 'available' ? state.data : null
  const report = (caught: unknown): void => {
    if (alive.current) setError(caught instanceof Error ? caught.message : String(caught))
  }
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      epoch.current++
      diffEpoch.current++
    }
  }, [])
  const refresh = useCallback(async (preserve?: ScRepository): Promise<void> => {
    const ticket = ++epoch.current
    const editingVersion = messageVersion.current
    const next = await api.read(cwd)
    if (!alive.current || ticket !== epoch.current) return
    setState(next)
    setCachedAt(null)
    setFreshReadFailed(false)
    if (next.status !== 'available' || next.data.id !== preserve?.id || next.data.revision !== preserve.revision) {
      diffEpoch.current++
      setSelected([])
      setDiff(null)
      setSelection(null)
    }
    if (next.status === 'available') {
      await messageQueue.current
      const [latest, commitDraft] = await Promise.all([
        api.operations({ repositoryId: next.data.id }),
        api.loadCommitDraft({ repositoryId: next.data.id })
      ])
      if (!alive.current || ticket !== epoch.current) return
      if (editingVersion === messageVersion.current) {
        setMessage(commitDraft?.message ?? '')
        setMessageHead(commitDraft?.head ?? next.data.head)
      }
      setOperations((previous) => {
        const merged = [
          ...latest,
          ...previous.filter((op) => op.repositoryId === next.data.id && op.status === 'unknown' && !latest.some((item) => item.id === op.id))
        ]
        rememberRead(api, cwd, next, merged)
        return merged
      })
      setRemote((value) => next.data.remotes.some((item) => item.name === value)
        ? value : next.data.remotes.length === 1 ? next.data.remotes[0].name : '')
    }
  }, [api, cwd])
  const firstCwd = useRef(cwd)
  useEffect(() => {
    // The initial cwd was already seeded from the last read; a later cwd is another repository.
    if (firstCwd.current === cwd) return
    firstCwd.current = cwd
    const cached = lastRead(api, cwd)
    setState(cached?.state ?? null)
    setCachedAt(cached?.at ?? null)
    setOperations(cached?.operations ?? [])
    setMessage('')
    setDelivery(null)
    setCommitTitle('')
    setSelected([])
    setCommitOpen(false)
    setConfirmation(null)
    setTransport(null)
    setTab('changes')
  }, [cwd])
  useEffect(() => {
    if (active) void refresh().catch((caught: unknown) => { setFreshReadFailed(true); report(caught) })
    else {
      epoch.current++
      diffEpoch.current++
      setConfirmation(null)
      setCommitOpen(false)
      setTransport(null)
      setActionsOpen(false)
      setDetailsOpen(false)
    }
  }, [active, refresh])
  useEffect(() => {
    if (selection && backToFiles.current?.offsetParent) backToFiles.current.focus()
  }, [selection?.path])

  async function execute(request: ScMutation): Promise<boolean> {
    // Opening a dialog is fine on an earlier read; sending a write is not.
    if (busyRef.current || !active || staleRef.current) return false
    busyRef.current = true
    setBusy(true)
    setRunningAction(request.action)
    setError('')
    const operationId = crypto.randomUUID()
    if (request.action === 'push' || request.action === 'fetch') runningOperation.current = { repositoryId: request.repositoryId, operationId }
    setCancelState('idle')
    let succeeded = false
    try {
      if (request.action === 'commit') await messageQueue.current
      const result = await api.mutate({ ...request, operationId })
      succeeded = result.status === 'succeeded'
      // The action has answered: its button is done. Writes stay locked (busy) until
      // the repository is read again, so nothing is sent against an old revision.
      runningOperation.current = null
      if (alive.current) setRunningAction(null)
      if (alive.current && currentCwd.current === cwd) {
        setOperations((previous) => [result, ...previous.filter((op) => op.id !== result.id)])
        if (result.status === 'succeeded') {
          if (request.action === 'commit') {
            setMessage('')
            setCommitTitle(request.message.trim().split('\n')[0])
          }
          if ((request.action === 'commit' || request.action === 'push') && result.evidence?.sha && repo) {
            setDelivery({ repositoryId: repo.id, branch: repo.branch, head: result.evidence.sha,
              next: request.action === 'commit' ? 'push' : 'pr' })
          }
        } else {
          // A definite failure stays where it happened; the record is one click away.
          setError(result.message)
        }
      }
    } catch (caught) {
      if (alive.current && currentCwd.current === cwd) {
        setOperations((previous) => [{
          id: operationId, repositoryId: request.repositoryId, action: request.action,
          status: 'unknown', startedAt: Date.now(), message: '未收到执行确认；先查询日志，不重复发送。'
        }, ...previous])
        setTab('operations')
      }
      report(caught)
    } finally {
      try { if (currentCwd.current === cwd) await refresh() } catch (caught) { report(caught) }
      busyRef.current = false
      runningOperation.current = null
      if (alive.current) {
        setBusy(false)
        setRunningAction(null)
      }
    }
    return succeeded
  }
  function updateMessage(value: string): void {
    if (!repo) return
    messageVersion.current++
    setMessage(value)
    setMessageHead(repo.head)
    messageQueue.current = messageQueue.current
      .then(() => api.saveCommitDraft({ repositoryId: repo.id, head: repo.head, message: value }))
      .catch(report)
  }
  function confirm(request: ScMutation, detail: string, afterSuccess?: () => Promise<void>): void {
    const gitAction = request.action === 'stage' || request.action === 'unstage' || request.action === 'commit' || request.action === 'push' || request.action === 'fetch'
      ? request.action : null
    setConfirmation({
      title: `确认${actionNames[request.action]}`, detail,
      blocker: repo?.writeBlocker ?? (gitAction ? repo?.actionBlockers[gitAction] : null),
      run: async () => { if (await execute(request)) await afterSuccess?.() }
    })
  }
  function toggleFile(path: string): void {
    setSelected((previous) => previous.includes(path) ? previous.filter((item) => item !== path) : [...previous, path])
  }
  async function inspectFile(path: string, staged: boolean): Promise<void> {
    if (!repo) return
    const ticket = ++diffEpoch.current
    setSelection({ path, staged })
    setDiff(null)
    try {
      const result = await api.diff({ repositoryId: repo.id, expectedRevision: repo.revision, path, staged })
      if (alive.current && ticket === diffEpoch.current) setDiff(result)
    } catch (caught) { report(caught) }
  }
  const expected = repo ? { repositoryId: repo.id, expectedRevision: repo.revision } : null
  const unknown = operations.some((op) => op.status === 'unknown' && !op.acknowledged)
  // An earlier read is shown, never written against.
  const locked = busy || cachedAt !== null
  const disabled = locked || !active || !!repo?.writeBlocker || unknown
  const slowAction = useDelayedFlag(runningAction !== null, LONG_WAIT_MS, 0)
  const showRefreshing = useDelayedFlag(refreshing)
  const cancelRunning = (): void => {
    const target = runningOperation.current
    if (!target || cancelState === 'requested') return
    setCancelState('requested')
    // Cancel only asks main to stop this operation's own git child; the operation's
    // own record says what happened (failed before sending, unknown after).
    void api.cancel(target).then((accepted) => {
      if (alive.current && !accepted && runningOperation.current === target) setCancelState('unavailable')
    }, () => { if (alive.current && runningOperation.current === target) setCancelState('unavailable') })
  }
  const manualRefresh = (): void => {
    if (refreshing || busy) return
    setRefreshing(true)
    void refresh().catch((caught: unknown) => { if (cachedAt !== null) setFreshReadFailed(true); report(caught) })
      .finally(() => { if (alive.current) setRefreshing(false) })
  }
  const primary = repo ? nextGitAction(repo, delivery, unknown) : null
  const scope = repo ? commitFiles(repo, selected) : []
  const selectedFile = repo?.files.find((file) => file.path === selection?.path)
  const pushed = repo && delivery?.repositoryId === repo.id && delivery.branch === repo.branch && delivery.head === repo.head && delivery.next === 'pr'
  const transportBlocker = transport && repo ? repo.writeBlocker ?? repo.actionBlockers[transport] : null
  const destination = repo?.remotes.find((item) => item.name === remote)
  const primaryClick = (): void => {
    if (primary?.action === 'commit') setCommitOpen(true)
    else if (primary?.action === 'push') setTransport('push')
    else if (primary?.action === 'pr') setTab('pr')
    else setTab('operations')
  }
  return (
    <section className="sc-panel" aria-label="源代码管理工作台" aria-busy={busy}>
      <header className="sc-header">
        <div><strong>{repo ? basename(repo.root) : '源代码管理'}</strong><span className="sc-branch"> / {repo?.branch ?? 'Detached / unborn'}</span>
          {repo && <small>{repo.upstream ? `上游 ${repo.upstream}` : '尚未设置上游'} · {pushed ? '本次推送已确认' : `↑${repo.ahead ?? '未知'} ↓${repo.behind ?? '未知'}`}</small>}
        </div>
        <div className="sc-header-actions">
          {!injectedApi && repo && active && typeof window !== 'undefined' && window.scry?.workspaceSelection?.tools &&
            <WorktreeTools key={repo.id} repo={repo} api={window.scry.workspaceSelection.tools}
              disabled={locked || refreshing} refresh={() => refresh(repo)} />}
          <button disabled={busy} onClick={() => setDetailsOpen(true)}>详情</button>
          <button disabled={busy} aria-busy={refreshing} aria-disabled={refreshing} title="刷新后需要重新选择工作区提交范围" onClick={manualRefresh}><BusyLabel busy={showRefreshing}>刷新</BusyLabel></button></div>
      </header>
      {error && <Notice tone="bad" role="alert" className="sc-notice sc-error" action={<>
        {repo && tab !== 'operations' && <Button size="sm" variant="quiet" className="sc-error-link" onClick={() => setTab('operations')}>查看操作记录</Button>}
        <IconButton size="sm" label="关闭错误提示" onClick={() => setError('')}><Icon name="x" /></IconButton>
      </>}>{error}</Notice>}
      {cachedAt !== null && repo && <Notice tone={freshReadFailed ? 'warn' : 'info'} className="sc-notice sc-cached" role="status">{freshReadFailed
        ? `显示的是 ${readTime(cachedAt)} 读取的状态；重新读取失败，不能写入，可点刷新重试。`
        : `显示的是 ${readTime(cachedAt)} 读取的状态，正在刷新；刷新完成前不能写入。`}</Notice>}
      {!state && <DelayedSkeletonRows loading={active} rows={4} label={sourceControlFileCopy.readingRepository} />}
      {state && state.status !== 'available' && <EmptyState size="card" className="sc-empty" picture="alert" announcement="alert"
        title={sourceControlFileCopy.repositoryReadFailed}
        actions={[{ label: sourceControlFileCopy.refreshRepository, icon: 'refresh', disabled: busy, busy: refreshing, onClick: manualRefresh }]} />}
      {repo && primary && expected && <>
        <Tabs
          className="sc-tabs"
          label="源代码管理页面"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'changes', label: '变更', count: repo.files.length },
            { value: 'pr', label: 'Pull Request' },
            { value: 'operations', label: '操作记录' }
          ]}
        />
        {repo.writeBlocker && <Notice tone="warn" className="sc-notice sc-global-blocker" role="status">{repo.writeBlocker}</Notice>}
        {!repo.writeBlocker && repo.actionBlockers.push && <Notice layout="strip" className="sc-inline-notice" action={<Button size="sm" onClick={() => setTransport('push')}>查看原因</Button>}>推送受限，本地提交按自身条件检查。</Notice>}
        <div className="sc-workspace-shell" hidden={tab !== 'changes'}>
          <div className={`sc-workspace${selection ? ' has-selection' : ''}`}>
            <section className="sc-file-pane" aria-label="本次提交范围">
              <header><strong>文件</strong><span>已选 {scope.length} / {repo.files.length}</span></header>
              <p className="sc-selection-help">勾选要提交的文件，点击文件查看差异</p>
              {!repo.files.length && <EmptyState size="row" className="sc-empty" title={sourceControlFileCopy.clean} />}
              {repo.files.map(file => <SourceControlFileRow key={file.path} file={file} buttonId={`${dialogId}-${file.path}`}
                selected={selection?.path === file.path} included={isStaged(file) || selected.includes(file.path)}
                busy={locked} unstageDisabled={disabled || !!repo.actionBlockers.unstage}
                onToggle={() => toggleFile(file.path)} onInspect={() => void inspectFile(file.path, isStaged(file))}
                onUnstage={() => confirm({ ...expected, action: 'unstage', paths: [file.path] }, sourceControlFileCopy.unstageDetail(file.path))} />)}
              <p className="sc-scope-note">勾选只确定提交范围。确认提交时才暂存所选文件；已有暂存内容始终纳入，未选工作区改动保留。</p>
            </section>
            <section className="sc-diff-pane" aria-label="文件差异">
              <header><button ref={backToFiles} className="sc-back-files" onClick={() => {
                diffEpoch.current++
                const path = selection?.path
                setSelection(null)
                requestAnimationFrame(() => document.getElementById(`${dialogId}-${path}`)?.focus())
              }}>← 文件</button><div><strong>{selection ? basename(selection.path) : '选择文件查看差异'}</strong>
                <small>{selection?.path}</small></div></header>
              {selection && selectedFile ? <div className="sc-diff-scroll">
                {isStaged(selectedFile) && selectedFile.worktree !== '.' && <div className="sc-diff-switch">
                  <Segmented label="文件差异范围" value={selection.staged ? 'staged' : 'unstaged'}
                    onChange={scope => { void inspectFile(selection.path, scope === 'staged') }}
                    options={[{ value: 'staged', label: '暂存内容' }, { value: 'unstaged', label: '未暂存余量' }]} />
                  <button disabled={disabled || !!repo.actionBlockers.stage} onClick={() => confirm({ ...expected, action: 'stage', paths: [selection.path], allowStagedOverwrite: true }, `${selection.path} 已有部分暂存。继续会用完整工作区版本替换此文件的 index 选择；其他文件的暂存保持不变。`)}>暂存整个文件…</button>
                </div>}
                {!diff ? <DelayedSkeletonRows loading rows={4} label={sourceControlFileCopy.readingDiff} />
                  : diff.status === 'available' ? <Patch diff={diff.data} path={selection.path} />
                    : <EmptyState size="row" announcement="alert" title={sourceControlFileCopy.diffReadFailed} />}
              </div> : repo.files.length > 0 ? <EmptyState size="row" className="sc-empty" title={sourceControlFileCopy.chooseFile} /> : null}
            </section>
          </div>
        </div>
        <div className="sc-scroll" hidden={tab !== 'pr'}>
          <GithubPullRequestPanel key={`${repo.id}:${repo.branch}`} repo={repo} active={active && tab === 'pr'} busy={locked} suggestedTitle={delivery?.head === repo.head ? commitTitle : ''} ask={confirm} report={report} api={api} />
        </div>
        {tab === 'operations' && <SourceControlOperations operations={operations} busy={locked}
          onReconcile={operationId => void api.reconcile({ repositoryId: repo.id, operationId }).then(() => refresh()).catch(report)}
          onAcknowledge={operationId => setConfirmation({
            title: sourceControlOperationCopy.acknowledgeTitle,
            detail: sourceControlOperationCopy.acknowledgeDetail,
            run: async () => { await api.acknowledge({ repositoryId: repo.id, operationId }); await refresh() }
          })} />}
        <footer className="sc-action-dock">
          <div className="sc-next-summary"><span>0{primary.step} / 03</span><div><strong>{primary.step === 1 ? scope.length ? `本次提交 ${scope.length} 个文件` : '先确认这次要提交哪些文件' : primary.step === 2 ? unknown ? '先核查未知操作，不重复发送' : '下一步：推送已存在的本地提交' : '下一步：查看或创建当前分支 PR'}</strong>
            <small>{primary.step === 1 ? '未选的工作区文件不会自动加入提交。' : primary.step === 2 ? '推送不包含未提交的工作区改动。' : '本次推送已确认；GitHub 状态需另行读取。'}</small></div></div>
          <div className="sc-dock-buttons">{(runningAction === 'push' || runningAction === 'fetch')
            ? <Button aria-busy={cancelState === 'requested'} aria-disabled={cancelState !== 'idle'} onClick={cancelRunning}>
              {cancelState === 'requested' ? '正在取消…' : cancelState === 'unavailable' ? '无法取消' : '取消'}</Button>
            : <Button variant="quiet" disabled={busy} onClick={() => setActionsOpen(true)}>其他操作</Button>}
            <Button variant="primary" disabled={busy || !active || (primary.action === 'commit' && !repo.files.length)} onClick={primaryClick}>
              {runningAction ? `正在${actionNames[runningAction]}…` : primary.label}
            </Button></div>
          <p className="sc-operation-status" role="status">{runningAction
            ? slowAction ? sourceControlOperationCopy.slow(actionNames[runningAction]) : '正在执行已确认的操作，请等待结果。'
            : busy ? '已收到结果，正在重新读取仓库状态…'
              : operations[0] ? `${actionNames[operations[0].action]} · ${statusNames[operations[0].status]} · ${operations[0].message}` : '尚未执行操作 · Git 状态与 Agent 文件证据独立'}</p>
        </footer>
      </>}
      {repo && expected && commitOpen && <SourceControlCommitDialog repo={repo} selected={selected} message={message} messageHead={messageHead}
        readBlocker={cachedAt !== null ? (freshReadFailed ? '仓库状态没能重新读取，暂不能提交；可关闭后点刷新重试。' : '正在重新读取仓库状态，完成后才能提交。') : null}
        onSelect={toggleFile} onMessage={updateMessage} onClose={() => setCommitOpen(false)} onCommit={() => {
          setCommitOpen(false)
          void execute({ ...expected, action: 'commit', paths: selected, message }).catch(report)
        }} />}
      {repo && detailsOpen && <SourceControlRepositoryDialog repo={repo} labelledBy={dialogId} onClose={() => setDetailsOpen(false)} />}
      {repo && actionsOpen && <ModalFrame labelledBy={dialogId} className="sc-actions-dialog" onClose={() => setActionsOpen(false)}>
        <div className="modal-head"><b id={dialogId}>其他 Git 操作</b>
          <ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} />
        </div>
        <div className="modal-body sc-modal-body"><div className="sc-other-actions">
          <Button variant="quiet" disabled={!repo.files.length} onClick={() => { setActionsOpen(false); setCommitOpen(true) }}>提交改动…</Button>
          <Button variant="quiet" onClick={() => { setActionsOpen(false); setTransport('push') }}>推送分支…</Button>
          <Button variant="quiet" onClick={() => { setActionsOpen(false); setTransport('fetch') }}>获取远端（Fetch）…</Button>
          <Button variant="quiet" onClick={() => { setActionsOpen(false); setTab('pr') }}>查看 / 创建 Pull Request</Button>
          <Button variant="quiet" onClick={() => { setActionsOpen(false); setTab('operations') }}>操作记录与核查</Button>
        </div></div>
        <div className="modal-foot sc-modal-foot"><Button onClick={() => requestModalClose()}>关闭</Button></div>
      </ModalFrame>}
      {repo && expected && transport && <SourceControlTransportDialog repo={repo} action={transport}
        remote={remote} destination={destination} disabled={disabled} blocker={transportBlocker}
        labelledBy={dialogId} onRemoteChange={setRemote} onClose={() => setTransport(null)}
        onConfirm={() => {
          const action = transport
          setTransport(null)
          void execute({ ...expected, action, remote }).catch(report)
        }} />}
      {confirmation && <ModalFrame labelledBy={dialogId} className="sc-confirm-dialog" onClose={() => setConfirmation(null)}>
        <div className="modal-head"><b id={dialogId}>{confirmation.title}</b>
          <ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} />
        </div>
        <div className="modal-body sc-modal-body">
          <pre className="sc-confirm-detail">{confirmation.detail}</pre>
          {confirmation.blocker && <Notice tone="warn" className="sc-notice" role="alert">{confirmation.blocker}</Notice>}
        </div>
        <div className="modal-foot sc-modal-foot">
          <Button onClick={() => setConfirmation(null)}>取消</Button>
          <Button variant="primary" disabled={!!confirmation.blocker || locked} onClick={() => {
            const action = confirmation.run
            setConfirmation(null)
            void action().catch(report)
          }}>确认执行</Button>
        </div>
      </ModalFrame>}
    </section>
  )
}
