import { useCallback, useEffect, useId, useState, type Dispatch, type SetStateAction } from 'react'
import type { Schedule, ScheduleDraft } from '@shared/fleet'
import type { FleetCopy, FleetLocale } from '../constants/fleet-copy'
import { fleetLocales, pickFleetCopy } from '../constants/fleet-copy'
import { useFleet } from '../hooks/useFleet'
import {
  createFleetSchedule,
  deleteFleetSchedule,
  consumeFleetEntry,
  ensureFleetLoaded,
  ensureFleetSchedules,
  fleetBusyKeys,
  loadMoreFleetHistory,
  loadMoreFleetSchedules,
  openFleetSession,
  refreshFleetHistory,
  refreshFleetSchedules,
  releaseFleetSchedulePage,
  runFleetScheduleNow,
  setFleetLocale,
  setFleetScheduleFilter,
  setFleetScheduleState,
  stopFleetRun,
  updateFleetSchedule,
  type FleetActionResult,
  type FleetScheduleFilter,
  type FleetState,
  type FleetTab
} from '../fleet-store'
import {
  changedSchedulePatch,
  duplicateScheduleDraft
} from '../fleet-form'
import { FleetNotificationCenter } from './FleetNotificationCenter'
import { FleetScheduleCard, isStopPending } from './FleetScheduleCard'
import { FleetScheduleEditor } from './FleetScheduleEditor'
import { FleetSessionsPanel } from './FleetSessionsPanel'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { EmptyState } from './primitives/EmptyState'
import { FieldMessage } from './primitives/FieldMessage'
import { Icon } from './primitives/Icon'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { ModalFrame, requestModalClose } from './ModalFrame'
import { Notice, type NoticeTone } from './primitives/Notice'
import { Segmented } from './primitives/Segmented'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { Tabs } from './primitives/Tabs'
import './fleet-view.css'

export type { FleetTab }

const TABS: readonly FleetTab[] = ['schedules', 'sessions', 'notifications']
const FILTERS: readonly FleetScheduleFilter[] = ['all', 'active', 'paused', 'completed']

function reasonText(reason: string | null, copy: FleetCopy): string {
  return (reason ?? '').length > 0 ? reason! : copy.errors.unknown
}

export function FleetView({ initialTab = 'schedules' }: { initialTab?: FleetTab } = {}): JSX.Element {
  const state = useFleet()
  const copy = pickFleetCopy(state.locale)
  const [tab, setTab] = useState<FleetTab>(() => state.fleetEntry?.tab ?? initialTab)
  const [editing, setEditing] = useState<{ schedule: Schedule | null; initialDraft?: ScheduleDraft } | null>(null)
  const [deleting, setDeleting] = useState<Schedule | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deletingBusy, setDeletingBusy] = useState(false)
  const [focusScheduleId, setFocusScheduleId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [notice, setNotice] = useState<ScheduleNotice | null>(null)
  const deleteTitleId = useId()

  useEffect(() => { ensureFleetLoaded() }, [])
  useEffect(() => { setNotice(null) }, [tab])
  const entry = state.fleetEntry
  useEffect(() => {
    if (!entry) return
    setTab(entry.tab)
    consumeFleetEntry()
  }, [entry])

  const handleFocusHandled = useCallback(() => setFocusScheduleId(null), [])
  const unavailable = state.availability === 'unavailable'
  const openSession = useCallback((sessionKey: string, machineId: string | null): void => {
    setTab('sessions')
    void openFleetSession(sessionKey, machineId)
  }, [])
  const openSchedule = useCallback((scheduleId: string): void => {
    setTab('schedules')
    setFocusScheduleId(scheduleId)
    void refreshFleetSchedules('all')
  }, [])

  const submitEditor = async (draft: ScheduleDraft): Promise<string | null> => {
    let result: FleetActionResult<Schedule>
    if (editing?.schedule) {
      const patch = changedSchedulePatch(editing.schedule, draft)
      if (!patch) return copy.validation.noChanges
      result = await updateFleetSchedule(editing.schedule.id, editing.schedule.revision, patch)
    } else {
      result = await createFleetSchedule(draft)
    }
    if (!result.ok) return copy.editor.submitFailed(reasonText(result.error, copy))
    setEditing(null)
    setAnnouncement(result.value.state === 'completed' ? '' : copy.editor.saved)
    setNotice(result.value.state === 'completed' ? { schedule: result.value, action: 'save' } : null)
    return null
  }

  const confirmDelete = (): void => {
    if (!deleting || deletingBusy) return
    setDeleteError(null)
    setDeletingBusy(true)
    void deleteFleetSchedule(deleting).then((result) => {
      setDeletingBusy(false)
      if (!result.ok) {
        setDeleteError(copy.card.deleteFailed(reasonText(result.error, copy)))
        return
      }
      setAnnouncement(copy.card.deleteDone(deleting.name))
      setNotice(current => noticeAfterScheduleDeletion(current, deleting.id))
      setDeleting(null)
    })
  }

  const tabItems = TABS.map((value) => ({
    value,
    label: copy.page.tabs[value],
    labelText: copy.page.tabs[value],
    id: `fleet-tab-${value}`,
    controls: `fleet-panel-${value}`,
    ...(value === 'notifications' && state.unreadBadge !== null && state.unreadBadge > 0
      ? { count: state.unreadBadge > 99 ? copy.nav.badgeCap : state.unreadBadge }
      : {})
  }))

  return (
    <section className="fleet-page" aria-label={copy.page.title}>
      <header className="fleet-head">
        <div className="fleet-head-text">
          <h1>{copy.page.title}</h1>
          <p>{copy.page.subtitle}</p>
        </div>
        <div className="fleet-head-actions">
          <Segmented
            label={copy.common.language}
            value={state.locale}
            onChange={(locale) => setFleetLocale(locale as FleetLocale)}
            options={fleetLocales().map((locale) => ({
              value: locale,
              label: locale === 'zh' ? copy.common.languageZh : copy.common.languageEn
            }))}
          />
          <Button
            variant="primary"
            disabled={unavailable}
            onClick={() => setEditing({ schedule: null })}
          >
            <Icon name="plus" /> {copy.page.newSchedule}
          </Button>
        </div>
      </header>

      <Tabs<FleetTab>
        label={copy.page.tabsLabel}
        value={tab}
        onChange={setTab}
        items={tabItems}
        className="fleet-tabs"
      />

      <div
        className="fleet-tabpanel"
        role="tabpanel"
        id={`fleet-panel-${tab}`}
        aria-labelledby={`fleet-tab-${tab}`}
      >
        {unavailable ? (
          <EmptyState
            size="page"
            picture="alert"
            title={copy.page.unavailableTitle}
            description={copy.page.unavailableDetail}
          />
        ) : tab === 'schedules' ? (
          <FleetScheduleList
            copy={copy}
            state={state}
            notice={notice}
            setNotice={setNotice}
            focusScheduleId={focusScheduleId}
            onFocusHandled={handleFocusHandled}
            onNew={(initialDraft) => setEditing({ schedule: null, initialDraft })}
            onEdit={(schedule) => setEditing({ schedule })}
            onDelete={(schedule) => { setDeleteError(null); setDeleting(schedule) }}
            onOpenSession={openSession}
          />
        ) : tab === 'sessions' ? (
          <FleetSessionsPanel copy={copy} />
        ) : (
          <FleetNotificationCenter copy={copy} onOpenSchedule={openSchedule} onOpenSession={openSession} />
        )}
      </div>

      {announcement && <p className="visually-hidden" role="status">{announcement}</p>}
      {tab !== 'schedules' && notice && 'schedule' in notice && notice.action === 'save' && (
        <FleetScheduleNotice notice={notice} manualRun={null} copy={copy} onClose={() => setNotice(null)} />
      )}

      {editing && (
        <FleetScheduleEditor
          key={editing.schedule?.id ?? 'new'}
          schedule={editing.schedule}
          initialDraft={editing.initialDraft}
          schedules={state.schedules.items}
          machines={state.machines.items}
          machinesError={
            state.machines.status === 'error' ? reasonText(state.machines.error, copy) : null
          }
          copy={copy}
          onClose={() => setEditing(null)}
          onSubmit={submitEditor}
        />
      )}

      {deleting && (
        <ModalFrame
          labelledBy={deleteTitleId}
          className="fleet-delete-modal"
          closeDisabled={deletingBusy}
          onClose={(reason) => { setDeleting(null); if (reason !== 'button') setDeleteError(null) }}
        >
          <div className="modal-head">
            <b id={deleteTitleId}>{copy.card.deleteTitle}</b>
            <ModalCloseButton
              aria-label={copy.common.close}
              disabled={deletingBusy}
              onClick={() => requestModalClose()}
            />
          </div>
          <div className="modal-body fleet-delete-body">
            <p>{copy.card.deleteDetail(deleting.name)}</p>
            <FieldMessage tone="error" role="alert">{deleteError}</FieldMessage>
          </div>
          <footer className="modal-foot fleet-delete-foot">
            <Button disabled={deletingBusy} onClick={() => requestModalClose()}>{copy.common.cancel}</Button>
            <Button
              variant="danger"
              disabled={deletingBusy}
              aria-busy={deletingBusy || undefined}
              onClick={confirmDelete}
            >
              <BusyLabel busy={deletingBusy}>
                {deletingBusy ? copy.card.deleting : copy.card.deleteConfirm}
              </BusyLabel>
            </Button>
          </footer>
        </ModalFrame>
      )}
    </section>
  )
}

export type ScheduleNotice =
  | { pendingId: string }
  | { tone: NoticeTone; text: string }
  | { schedule: Schedule; action: 'toggle' | 'duplicate' | 'save' }
  | { manualName: string }

type SetNotice = Dispatch<SetStateAction<ScheduleNotice | null>>

// A later action, dismissal or tab change replaces this request's slot.
// Resolving a request never brings back a notice from an older page.
export function beginScheduleNotice(setNotice: SetNotice, scheduleId: string) {
  const pending = { pendingId: scheduleId }
  setNotice(pending)
  return (notice: ScheduleNotice | null) => setNotice(current => current === pending ? notice : current)
}

export function noticeAfterScheduleDeletion(current: ScheduleNotice | null, deletedId: string): ScheduleNotice | null {
  if (current && 'pendingId' in current && current.pendingId === deletedId) return null
  return current && 'schedule' in current && current.schedule.id === deletedId ? null : current
}

export function FleetScheduleNotice({
  notice,
  manualRun,
  copy,
  onClose
}: {
  notice: ScheduleNotice
  manualRun: FleetState['manualRun']
  copy: FleetCopy
  onClose: () => void
}): JSX.Element | null {
  let tone: NoticeTone
  let text: string
  if ('pendingId' in notice) return null
  if ('schedule' in notice) {
    const { schedule, action } = notice
    tone = schedule.state === 'completed' ? 'warn' : 'info'
    if (schedule.state === 'completed') text = copy.card.noUpcomingRun(schedule.name)
    else if (action === 'duplicate') text = copy.card.duplicateDone(schedule.name)
    else if (action === 'save') text = copy.editor.saved
    else text = schedule.state === 'paused' ? copy.card.pauseDone(schedule.name) : copy.card.resumeDone(schedule.name)
  } else if ('manualName' in notice) {
    const name = notice.manualName
    const manual = manualRun?.result
    if (!manual) return null
    const run = manual.ok ? manual.value : null
    const rejected = !manual.ok && manual.code === 'model_permission_unsupported'
    if (rejected) {
      tone = 'bad'
      text = copy.errors.modelPermission
    } else if (!run || run.status === 'unknown') {
      tone = 'warn'
      text = copy.card.runUnconfirmed(name)
    } else {
      tone = run.status === 'failed' ? 'bad' : run.status === 'skipped' ? 'warn' : 'info'
      text = copy.card.runResult(name, copy.history.statuses[run.status])
    }
    if (run && isStopPending(run)) text += ` ${copy.history.stopRequested}`
    const reason = manual.ok ? manual.value.error : manual.error
    if (reason && !rejected) text += ` ${copy.history.error(reason)}`
  } else {
    ({ tone, text } = notice)
  }
  return (
    <Notice
      tone={tone}
      size="sm"
      role={tone === 'info' ? 'status' : 'alert'}
      action={<Button size="sm" onClick={onClose}>{copy.common.close}</Button>}
    >
      {text}
    </Notice>
  )
}

function FleetScheduleList({
  copy,
  state,
  notice,
  setNotice,
  focusScheduleId,
  onFocusHandled,
  onNew,
  onEdit,
  onDelete,
  onOpenSession
}: {
  copy: FleetCopy
  state: FleetState
  notice: ScheduleNotice | null
  setNotice: SetNotice
  focusScheduleId: string | null
  onFocusHandled: () => void
  onNew: (draft?: ScheduleDraft) => void
  onEdit: (schedule: Schedule) => void
  onDelete: (schedule: Schedule) => void
  onOpenSession: (sessionKey: string, machineId: string | null) => void
}): JSX.Element {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [manualNotice, setManualNotice] = useState<{ id: string; name: string } | null>(null)
  const manual = manualNotice?.id === state.manualRun?.scheduleId ? state.manualRun : null
  const schedulesState = state.schedules
  const creating = Boolean(state.busy[fleetBusyKeys.create])
  const schedules = schedulesState.items
  const loading = schedulesState.status === 'loading'
  const error = reasonText(schedulesState.error, copy)

  useEffect(() => {
    ensureFleetSchedules()
    return releaseFleetSchedulePage
  }, [])

  useEffect(() => {
    if (!focusScheduleId) return
    const exists = schedules.some((schedule) => schedule.id === focusScheduleId)
    if (exists) {
      setExpanded((current) => new Set(current).add(focusScheduleId))
      const frame = window.requestAnimationFrame(() => {
        const node = [...document.querySelectorAll<HTMLElement>('[data-schedule-id]')].find(
          (element) => element.dataset.scheduleId === focusScheduleId
        )
        node?.scrollIntoView({ block: 'nearest' })
      })
      onFocusHandled()
      return () => window.cancelAnimationFrame(frame)
    }
    if (schedulesState.status === 'ready') onFocusHandled()
    return undefined
  }, [focusScheduleId, schedules, schedulesState.status, onFocusHandled])

  const toggleHistory = (scheduleId: string): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(scheduleId)) next.delete(scheduleId)
      else next.add(scheduleId)
      return next
    })
  }

  const refresh = (): void => {
    void refreshFleetSchedules()
    if (manual) void refreshFleetHistory(manual.scheduleId)
    for (const { id } of schedules) {
      if (expanded.has(id) && manual?.scheduleId !== id) void refreshFleetHistory(id)
    }
  }

  const runNow = (schedule: Schedule): void => {
    setNotice(null)
    setManualNotice({ id: schedule.id, name: schedule.name })
    void runFleetScheduleNow(schedule.id)
  }

  const toggleState = (schedule: Schedule, next: 'active' | 'paused'): void => {
    const finish = beginScheduleNotice(setNotice, schedule.id)
    void setFleetScheduleState(schedule, next).then((result) => {
      finish(result.ok ? { schedule: result.value, action: 'toggle' }
        : { tone: 'bad', text: copy.card.actionFailed(reasonText(result.error, copy)) })
    })
  }

  const duplicate = (schedule: Schedule): void => {
    if (creating) return
    const draft: ScheduleDraft = duplicateScheduleDraft(schedule, copy)
    if (draft.trigger.kind === 'once' && draft.trigger.at <= Date.now()) {
      setNotice(null)
      onNew(draft)
      return
    }
    const finish = beginScheduleNotice(setNotice, schedule.id)
    void createFleetSchedule(draft).then((result: FleetActionResult<Schedule>) => {
      finish(result.ok ? { schedule: result.value, action: 'duplicate' }
        : { tone: 'bad', text: copy.card.actionFailed(reasonText(result.error, copy)) })
    })
  }

  const stopRun = (schedule: Schedule, runId: string): void => {
    const finish = beginScheduleNotice(setNotice, schedule.id)
    void stopFleetRun(schedule.id, runId).then((result) => {
      finish(result && !result.ok ? { tone: 'bad', text: copy.card.stopFailed(reasonText(result.error, copy)) } : null)
    })
  }

  const filtered = schedulesState.filter !== 'all'

  return (
    <section className="fleet-panel" aria-label={copy.page.tabs.schedules}>
      <div className="fleet-list-toolbar">
        <Segmented
          label={copy.filters.label}
          value={schedulesState.filter}
          onChange={(value) => setFleetScheduleFilter(value as FleetScheduleFilter)}
          options={FILTERS.map((filter) => ({ value: filter, label: copy.filters[filter] }))}
        />
        <div className="fleet-list-toolbar-end">
          {schedulesState.status === 'ready' && schedules.length > 0 && (
            <span className="fleet-list-count">{copy.list.count(schedulesState.total, schedules.length)}</span>
          )}
          <Button
            size="sm"
            disabled={loading}
            aria-busy={loading || undefined}
            onClick={refresh}
          >
            <Icon name="refresh" /> {loading ? copy.common.refreshing : copy.common.refresh}
          </Button>
        </div>
      </div>

      {manualNotice && manual && (
        <FleetScheduleNotice notice={{ manualName: manualNotice.name }} manualRun={manual} copy={copy}
          onClose={() => setManualNotice(null)} />
      )}
      {notice && (
        <FleetScheduleNotice notice={notice} manualRun={null} copy={copy} onClose={() => setNotice(null)} />
      )}

      {schedulesState.status === 'error' && schedules.length === 0 && (
        <EmptyState
          size="page"
          picture="alert"
          announcement="alert"
          title={copy.list.readFailedTitle}
          description={copy.list.readFailedDetail(error)}
          actions={[{ label: copy.common.retry, icon: 'refresh', onClick: refresh }]}
        />
      )}
      {schedulesState.status === 'error' && schedules.length > 0 && (
        <Notice
          tone="bad"
          role="alert"
          action={<Button size="sm" onClick={refresh}>{copy.common.retry}</Button>}
        >
          {copy.list.readFailedDetail(error)}
        </Notice>
      )}
      {schedulesState.status === 'ready' && schedulesState.error && schedules.length > 0 && (
        <Notice
          tone="bad"
          role="alert"
          action={<Button size="sm" onClick={() => { void loadMoreFleetSchedules() }}>{copy.common.retry}</Button>}
        >
          {copy.list.readFailedDetail(error)}
        </Notice>
      )}
      {(schedulesState.status === 'idle' || (loading && schedules.length === 0)) && (
        <DelayedSkeletonRows loading rows={3} label={copy.list.loading} />
      )}
      {schedulesState.status === 'ready' && schedules.length === 0 && (
        filtered ? (
          <EmptyState
            size="page"
            picture="filter"
            title={copy.list.emptyFilteredTitle}
            description={copy.list.emptyFilteredDetail}
            actions={[{ label: copy.filters.all, intent: 'secondary', onClick: () => setFleetScheduleFilter('all') }]}
          />
        ) : (
          <EmptyState
            size="page"
            picture="clock"
            title={copy.list.emptyTitle}
            description={copy.list.emptyDetail}
            actions={[{ label: copy.list.createFirst, onClick: () => onNew() }]}
          />
        )
      )}

      {schedules.length > 0 && (
        <div className="fleet-card-list">
          {schedules.map((schedule) => (
            <div key={schedule.id} data-schedule-id={schedule.id}>
              <FleetScheduleCard
                schedule={schedule}
                history={state.histories[schedule.id]}
                copy={copy}
                expanded={expanded.has(schedule.id)}
                busy={state.busy}
                onToggleHistory={() => toggleHistory(schedule.id)}
                onEdit={() => onEdit(schedule)}
                onDuplicate={() => duplicate(schedule)}
                onPause={() => toggleState(schedule, 'paused')}
                onResume={() => toggleState(schedule, 'active')}
                onRunNow={() => runNow(schedule)}
                onDelete={() => onDelete(schedule)}
                onStopRun={(runId) => stopRun(schedule, runId)}
                onOpenSession={onOpenSession}
                onRetryHistory={() => { void refreshFleetHistory(schedule.id) }}
                onLoadMoreHistory={() => { void loadMoreFleetHistory(schedule.id) }}
              />
            </div>
          ))}
        </div>
      )}

      {schedulesState.cursor && schedules.length > 0 && (
        <div className="fleet-panel-more">
          <Button
            size="sm"
            disabled={schedulesState.loadingMore}
            aria-busy={schedulesState.loadingMore || undefined}
            onClick={() => { void loadMoreFleetSchedules() }}
          >
            <BusyLabel busy={schedulesState.loadingMore}>
              {schedulesState.loadingMore ? copy.common.loading : copy.common.loadMore}
            </BusyLabel>
          </Button>
        </div>
      )}
    </section>
  )
}
