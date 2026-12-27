import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceSelectionController } from '../hooks/useWorkspaceSelection'
import { useFixedVirtualRows } from '../hooks/useFixedVirtualRows'
import { useOverlayPosition } from '../hooks/useOverlayPosition'
import { workspaceCopy as copy } from '../constants/workspace-copy'
import { dependencySummary, worktreeCopy } from '../constants/worktree-copy'
import { DependencyPreference } from './DependencyReuse'
import { Icon, type IconName } from './primitives/Icon'
import { TurningIcon } from './primitives/TurningIcon'
import { EmptyState } from './primitives/EmptyState'
import type { ComposerAttentionItem } from './chat-view/composer-attention'
import './workspace-picker.css'

const branchLabel = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, '')

const pathTail = (path: string): string => {
  const parts = path.split('/').filter(Boolean)
  return parts.slice(-2).join('/') || path
}

function WorkspaceChoicesList({ controller }: { controller: WorkspaceSelectionController }) {
  const { choices, selection, validating } = controller
  const intent = selection && !('invalid' in selection) ? selection.intent : undefined
  const rows = !choices ? [] : choices.page.kind === 'branches'
    ? choices.page.items.map(branch => {
      const current = branch.name === `refs/heads/${choices.branch}`
      const selectedRef = intent?.kind === 'newWorktree' ? intent.base.name : intent?.kind === 'current' ? intent.branch?.name : undefined
      const disabled = intent?.kind !== 'newWorktree' && (branch.kind === 'remote' || choices.dirty && !current && !branch.worktreeIds.length)
      return { id: branch.name, icon: undefined, label: branchLabel(branch.name), secondary: undefined,
        note: current ? copy.currentBadge : branch.worktreeIds.length ? copy.worktreeBadge : branch.kind === 'remote' ? copy.remoteBadge : undefined,
        title: disabled ? branch.kind === 'remote' ? copy.remoteRefs : copy.dirtySwitch : branchLabel(branch.name),
        selected: selectedRef ? branch.name === selectedRef : current, disabled,
        select: () => { void controller.chooseBranch(branch) } }
    })
    : choices.page.items.filter(tree => !tree.current).map(tree => {
      const disabled = tree.busy || tree.bare || tree.locked !== null || tree.prunable !== null
      const folder = tree.path.split('/').filter(Boolean).at(-1) ?? tree.path
      return { id: tree.id, icon: (tree.branchRef ? 'branch' : 'folder') as IconName,
        label: tree.branchRef ? branchLabel(tree.branchRef) : folder,
        secondary: tree.branchRef ? pathTail(tree.path) : tree.head ? copy.detached(tree.head) : copy.existingWorktree,
        note: disabled ? tree.busy ? copy.occupied : copy.invalidWorktree : undefined,
        title: disabled ? tree.busy ? copy.occupied : copy.invalidWorktree : tree.path,
        selected: intent?.kind === 'existingWorktree' && tree.id === intent.worktreeId, disabled,
        select: () => { void controller.chooseWorktree(tree) } }
    })
  const id = useId()
  const [active, setActive] = useState(0)
  const rowHeight = choices?.page.kind === 'worktrees' ? 58 : 36
  // 整行高度：272 不是 36 的整数倍，直接封顶会在底部裁出半行。
  const listMaxHeight = Math.max(rowHeight, Math.floor(272 / rowHeight) * rowHeight)
  const virtual = useFixedVirtualRows(rows.length, rowHeight)
  if (!rows.length) return controller.editor.menu === 'workspace' && !controller.editor.query ? null
    : <EmptyState size="menu" className="workspace-picker-note" announcement={controller.editor.query.trim() ? 'polite' : undefined}
      title={controller.editor.query.trim() ? copy.noMatches(controller.editor.query) : copy.noBranches} />
  return <div ref={virtual.ref} className="workspace-choice-list" style={{ maxHeight: listMaxHeight }}
    role="listbox" tabIndex={0} aria-label={copy.results} data-workspace-navigation
    aria-activedescendant={active >= virtual.start && active < virtual.end ? `${id}-${active}` : undefined}
    onKeyDown={event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); event.stopPropagation()
        if (!rows[active]?.disabled && !validating) rows[active]?.select()
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault(); event.stopPropagation()
      const step = event.key === 'ArrowUp' || event.key === 'End' ? -1 : 1
      let index = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : active + step
      while (index >= 0 && index < rows.length && rows[index].disabled) index += step
      if (index < 0 || index >= rows.length) return
      setActive(index)
      virtual.reveal(index)
    }}>
    <div style={{ height: virtual.totalHeight, position: 'relative' }}>
      {rows.slice(virtual.start, virtual.end).map((row, index) => <button key={row.id} type="button"
        role="option" id={`${id}-${virtual.start + index}`} tabIndex={-1} aria-selected={row.selected}
        aria-setsize={rows.length} aria-posinset={virtual.start + index + 1} disabled={row.disabled || validating} title={row.title}
        className={`workspace-choice${row.selected ? ' selected' : ''}${virtual.start + index === active ? ' keyboard-active' : ''}`}
        style={{ position: 'absolute', insetInline: 0, top: (virtual.start + index) * rowHeight, height: rowHeight }}
        onClick={row.select}>
        {row.icon && <Icon name={row.icon} />}
        <span className="workspace-choice-name"><strong>{row.label}</strong>{row.secondary && <small>{row.secondary}</small>}</span>
        {row.note && <span className="workspace-choice-note">{row.note}</span>}
        {row.selected && <Icon name="check" />}
      </button>)}
    </div>
  </div>
}

function WorkspacePicker({ controller, anchor, id }: {
  controller: WorkspaceSelectionController
  anchor: HTMLButtonElement
  id: string
}) {
  const panel = useRef<HTMLDivElement | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const { editor, choices, loading, validating, error, close, selection } = controller
  const mode = selection && !('invalid' in selection) ? selection.intent.kind : 'current'
  const workspaceMenu = editor.menu === 'workspace'
  // 从 composer 向上开；上面不够就翻到下方，再不够就封顶滚动。
  const position = useOverlayPosition({ open: true, anchor, placement: workspaceMenu ? 'top-start' : 'top-end', capHeight: true })
  useEffect(() => {
    const dismiss = (event: PointerEvent): void => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !anchor.contains(event.target)) close()
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [close, anchor])
  useEffect(() => {
    const active = document.activeElement
    // Hidden panels reject focus. Once visible, respect any focus the user already moved.
    if (!position.ready || (active !== document.body && active !== anchor)) return
    if (workspaceMenu) panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    else search.current?.focus()
  }, [anchor, position.ready, workspaceMenu])
  useEffect(() => () => {
    if (document.activeElement === document.body || panel.current?.contains(document.activeElement)) anchor.focus()
  }, [anchor])
  return createPortal(<div ref={(node) => { panel.current = node; position.setFloating(node) }} id={id} className="workspace-picker" style={position.floatingStyles}
    role="dialog" aria-label={workspaceMenu ? copy.mode : copy.search} onBlur={event => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget) && !anchor.contains(event.relatedTarget)) close()
    }} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); anchor.focus(); return }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      if (event.target instanceof HTMLInputElement && (event.key === 'Home' || event.key === 'End')) return
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-workspace-navigation]:not(:disabled)'))
      if (!buttons.length) return
      event.preventDefault()
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
      buttons[next]?.focus()
    }}>
    {workspaceMenu && <div role="listbox" aria-label={copy.mode}>
      <div className="workspace-picker-label" aria-hidden="true">{copy.mode}</div>
      <button type="button" className={`workspace-mode-choice${mode === 'current' ? ' selected' : ''}`} data-workspace-navigation
        role="option" aria-selected={mode === 'current'} disabled={validating} onClick={controller.reset}>
        <Icon name="folder" /><span>{copy.current}</span>{mode === 'current' && <Icon name="check" />}
      </button>
      <button type="button" className={`workspace-mode-choice${mode === 'newWorktree' ? ' selected' : ''}`} data-workspace-navigation
        role="option" aria-selected={mode === 'newWorktree'} title={copy.cleanWorktree} disabled={!choices?.head || loading || validating}
        onClick={() => { void controller.chooseNewWorktree() }}>
        <Icon name="branch" /><span>{copy.newWorktree}</span>{mode === 'newWorktree' && <Icon name="check" />}
      </button>
    </div>}
    {workspaceMenu && choices && controller.dependencyTools && choices.dependencyReuse !== undefined &&
      <DependencyPreference key={choices.repositoryId} repositoryId={choices.repositoryId} enabled={choices.dependencyReuse}
        disabled={loading || validating} configure={controller.dependencyTools.configure} refresh={controller.dependencyTools.refresh} />}
    {(!workspaceMenu || editor.query || (choices?.page.items.length ?? 0) > 6 || editor.cursor || choices?.nextCursor) &&
      <div className="workspace-ref-search">
        <Icon name="search" />
        <input ref={search} type="search" value={editor.query} aria-label={copy.search} placeholder={workspaceMenu ? copy.searchWorktreePlaceholder : copy.searchPlaceholder}
          maxLength={240} disabled={validating} onChange={event => controller.changeEditor({ query: event.target.value, cursor: undefined })} />
      </div>}
    {loading ? <p role="status" className="workspace-picker-note">{copy.loading}</p>
      : (!error || choices?.page.items.length) ? <>
        {workspaceMenu && choices?.page.kind === 'worktrees' && choices.page.items.some(tree => !tree.current) &&
          <div className="workspace-picker-label workspace-picker-section" aria-hidden="true">{copy.existingWorktree}</div>}
        <WorkspaceChoicesList key={JSON.stringify([editor.menu, editor.query, editor.cursor])} controller={controller} />
      </> : null}
    {error && <div className="workspace-picker-error"><EmptyState size="menu" announcement="alert" title={copy.choicesReadFailed} />
      <button type="button" onClick={controller.refresh} disabled={loading || validating}>{copy.refresh}</button>
    </div>}
    {choices?.limited && <p className="workspace-picker-note">{copy.limited}</p>}
    {(editor.cursor || choices?.nextCursor) && <footer className="workspace-picker-footer">
      {editor.cursor && <button type="button" onClick={controller.firstPage} disabled={loading || validating}>{copy.firstPage}</button>}
      {choices?.nextCursor && <button type="button" onClick={controller.nextPage} disabled={loading || validating}>{copy.next}</button>}
    </footer>}
  </div>, document.body)
}

export function workspaceSelectionAttentionItems(
  controller: WorkspaceSelectionController,
  onOpenRun?: (cwd: string, runId: string) => void
): ComposerAttentionItem[] {
  const { selection, operation, busy, editable, blockedReason } = controller
  if (!editable || busy) return []
  const validSelection = Boolean(selection && !('invalid' in selection))
  const inspectAction = validSelection
    ? { label: copy.inspect, onClick: () => { void controller.inspect() } }
    : undefined

  if (operation?.phase === 'registered') {
    const canOpen = Boolean(onOpenRun && operation.runId && operation.workspace)
    return [{
      key: 'workspace-recovery:registered',
      tone: 'warn',
      priority: 1,
      highRisk: true,
      role: 'status',
      title: copy.registered,
      className: 'workspace-context-recovery',
      action: canOpen
        ? {
            label: copy.openRun,
            primary: true,
            onClick: () => onOpenRun!(operation.workspace!.cwd, operation.runId!)
          }
        : inspectAction,
      secondaryActions: canOpen && inspectAction ? [inspectAction] : undefined
    }]
  }

  if (operation && (operation.phase === 'git_requested' || operation.phase === 'start_requested')) {
    return [{
      key: `workspace-recovery:${operation.phase}`,
      tone: 'warn',
      priority: 1,
      highRisk: true,
      role: 'status',
      title: blockedReason ?? copy.unknown,
      className: 'workspace-context-recovery',
      action: inspectAction
    }]
  }

  if (blockedReason && blockedReason !== copy.loading) {
    return [{
      key: 'workspace-recovery:blocked',
      tone: 'warn',
      priority: 2,
      highRisk: true,
      role: 'status',
      title: blockedReason,
      className: 'workspace-context-recovery',
      action: inspectAction
    }]
  }

  if (operation?.phase === 'prepared') {
    return [{
      key: 'workspace-recovery:prepared',
      tone: 'info',
      priority: 3,
      highRisk: false,
      role: 'status',
      title: copy.prepared,
      className: 'workspace-context-recovery',
      action: inspectAction
    }]
  }

  return []
}

export function WorkspaceContext({ controller, cwd, isWorktree = false }: {
  controller: WorkspaceSelectionController
  cwd: string | null
  isWorktree?: boolean
  onOpenRun?: (cwd: string, runId: string) => void
}) {
  const workspaceAnchor = useRef<HTMLButtonElement>(null)
  const refsAnchor = useRef<HTMLButtonElement>(null)
  const id = useId()
  const { selection, metadata, operation, busy, editable } = controller
  if (!cwd && !selection && !operation && !busy && !controller.blockedReason) return null
  const intent = selection && !('invalid' in selection) ? selection.intent : undefined
  const mode = intent?.kind ?? 'current'
  const modeLabel = !editable && mode === 'current' && isWorktree ? copy.worktree : copy[mode]
  const preparingNonWorktree = Boolean(editable && busy && selection && intent?.kind !== 'newWorktree')
  const branch = intent?.kind === 'newWorktree' ? copy.baseRef(branchLabel(intent.base.name))
    : intent?.kind === 'current' && intent.branch ? branchLabel(intent.branch.name)
      : intent?.kind === 'existingWorktree' ? metadata?.selectedWorktree?.branchRef
        ? branchLabel(metadata.selectedWorktree.branchRef) : copy.existingWorktree
        : metadata?.branch ?? (metadata?.head ? copy.detached(metadata.head) : metadata ? copy.unborn : copy.unavailable)
  const target = intent?.kind === 'existingWorktree' ? metadata?.selectedWorktree?.path : cwd
  const anchor = controller.editor.menu === 'workspace' ? workspaceAnchor.current : refsAnchor.current
  const toggle = (menu: 'workspace' | 'refs'): void => {
    if (controller.open && controller.editor.menu === menu) controller.close()
    else controller.show(menu)
  }
  return <div className="workspace-context workspace-composer-context" aria-label={copy.label}>
    <div className="workspace-context-strip">
      <button ref={workspaceAnchor} type="button" data-workspace-menu="workspace" disabled={!controller.canChange || !cwd}
        onClick={() => toggle('workspace')} aria-haspopup="dialog" aria-expanded={controller.open && controller.editor.menu === 'workspace'} aria-controls={id}
        aria-busy={preparingNonWorktree || undefined}
        title={preparingNonWorktree ? copy.preparing : !editable ? copy.readonly : intent?.kind === 'newWorktree' ? copy.newBranchTarget(intent.newBranch) : target ? copy.target(target) : copy.noProject}
        aria-label={`${copy.change}：${modeLabel}`}>
        {preparingNonWorktree ? <TurningIcon busy /> : <Icon name={editable ? mode === 'current' ? 'folder' : 'branch' : 'lock'} />}
        <span>{modeLabel}</span>{editable && <Icon name="chevronDown" />}
      </button>
      <button ref={refsAnchor} type="button" data-workspace-menu="refs" disabled={!controller.canChange || !cwd || mode === 'existingWorktree'}
        onClick={() => toggle('refs')} aria-haspopup="dialog" aria-expanded={controller.open && controller.editor.menu === 'refs'} aria-controls={id}
        aria-label={`${copy.branch}：${branch}`}>
        <Icon name="branch" /><span>{branch}</span>{editable && mode !== 'existingWorktree' && <Icon name="chevronDown" />}
      </button>
      {!editable && metadata?.dependencies &&
        <span className="workspace-reuse-result" title={dependencySummary(metadata.dependencies)}>
          {worktreeCopy.badge(metadata.dependencies)}
        </span>}
    </div>
    {controller.open && anchor && <WorkspacePicker key={controller.editor.menu} controller={controller} anchor={anchor} id={id} />}
  </div>
}
