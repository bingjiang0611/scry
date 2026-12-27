import {
  FLEET_MAX_NOTIFICATION_IDS,
  FLEET_NOTIFICATION_LIST_MAX_LIMIT,
  FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT,
  FLEET_SCHEDULE_LIST_DEFAULT_LIMIT,
  FLEET_SESSION_LIST_DEFAULT_LIMIT,
  FLEET_SESSION_READ_DEFAULT_LIMIT
} from '@shared/fleet'
import type {
  FleetNotification,
  FleetNotificationPage,
  FleetPort,
  FleetRequest,
  FleetResult,
  FleetSchedulePage,
  FleetScheduleRunPage,
  FleetSessionListPage,
  FleetSessionListRow,
  FleetSessionReadPage,
  MachineSummary,
  Schedule,
  ScheduleDraft,
  SchedulePatch,
  ScheduleRun,
  ScheduleStateInput
} from '@shared/fleet'
import { browserStorage } from './browser-storage'
import { pickFleetCopy, type FleetLocale } from './constants/fleet-copy'
import { localeFromUnknown } from './fleet-form'

export type FleetAvailability = 'unknown' | 'available' | 'unavailable'
export type FleetTab = 'schedules' | 'sessions' | 'notifications'
export type FleetScheduleFilter = ScheduleStateInput | 'completed' | 'all'
export type FleetLoadStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface FleetHistoryState {
  manualRun?: FleetManualRun
  status: FleetLoadStatus
  runs: ScheduleRun[]
  cursor: string | null
  total: number
  error: string | null
  loadingMore: boolean
}

export interface FleetSessionDetailState {
  sessionKey: string
  machineId: string | null
  status: 'loading' | 'ready' | 'error'
  page: FleetSessionReadPage | null
  error: string | null
  olderError: string | null
  loadingOlder: boolean
}

export interface FleetState {
  availability: FleetAvailability
  locale: FleetLocale
  schedules: {
    filter: FleetScheduleFilter
    status: FleetLoadStatus
    items: Schedule[]
    cursor: string | null
    total: number
    error: string | null
    loadingMore: boolean
  }
  histories: Record<string, FleetHistoryState>
  manualRun: FleetManualRun | null
  machines: {
    status: FleetLoadStatus
    items: MachineSummary[]
    error: string | null
  }
  sessions: {
    status: FleetLoadStatus
    items: FleetSessionListRow[]
    cursor: string | null
    total: number
    error: string | null
    loadingMore: boolean
  }
  sessionDetail: FleetSessionDetailState | null
  notifications: {
    unreadOnly: boolean
    status: FleetLoadStatus
    items: FleetNotification[]
    cursor: string | null
    total: number
    unread: number | null
    error: string | null
    loadingMore: boolean
  }
  unreadBadge: number | null
  fleetEntry: { tab: FleetTab; seq: number } | null
  busy: Record<string, boolean>
}

type FleetFailure = { ok: false; error: string; code?: 'model_permission_unsupported' }
export type FleetActionResult<T> = { ok: true; value: T } | FleetFailure
type ManualIntent = { scheduleId: string; clientRequestId: string }
type FleetManualRun = ManualIntent & { result: FleetActionResult<ScheduleRun> | null }
export type FleetManualRunResult = ManualIntent & FleetActionResult<ScheduleRun>

export const FLEET_LOCALE_STORAGE_KEY = 'scry.fleet.locale'

export class FleetUnavailableError extends Error {
  constructor() {
    super('fleet port unavailable')
    this.name = 'FleetUnavailableError'
  }
}

export const fleetBusyKeys = {
  create: 'create',
  update: (scheduleId: string) => `update:${scheduleId}`,
  delete: (scheduleId: string) => `delete:${scheduleId}`,
  run: (scheduleId: string) => `run:${scheduleId}`,
  stop: (runId: string) => `stop:${runId}`,
  read: (notificationId: string) => `read:${notificationId}`,
  readAll: 'readAll',
  sessionsMore: 'sessionsMore',
  notificationsMore: 'notificationsMore'
}

function readStoredLocale(): FleetLocale {
  try {
    return localeFromUnknown(browserStorage()?.getItem(FLEET_LOCALE_STORAGE_KEY)) ?? 'zh'
  } catch {
    return 'zh'
  }
}

function persistLocale(locale: FleetLocale): void {
  try {
    browserStorage()?.setItem(FLEET_LOCALE_STORAGE_KEY, locale)
  } catch {
    // Preference persistence is best effort; the in-memory locale still applies.
  }
}

function emptyHistory(): FleetHistoryState {
  return { status: 'idle', runs: [], cursor: null, total: 0, error: null, loadingMore: false }
}

function initialState(): FleetState {
  return {
    availability: fleetPort() ? 'available' : 'unavailable',
    locale: readStoredLocale(),
    schedules: {
      filter: 'all',
      status: 'idle',
      items: [],
      cursor: null,
      total: 0,
      error: null,
      loadingMore: false
    },
    histories: {},
    manualRun: null,
    machines: { status: 'idle', items: [], error: null },
    sessions: { status: 'idle', items: [], cursor: null, total: 0, error: null, loadingMore: false },
    sessionDetail: null,
    notifications: {
      unreadOnly: false,
      status: 'idle',
      items: [],
      cursor: null,
      total: 0,
      unread: null,
      error: null,
      loadingMore: false
    },
    unreadBadge: null,
    fleetEntry: null,
    busy: {}
  }
}

let state: FleetState = initialState()
const listeners = new Set<() => void>()
let schedulesSeq = 0
let sessionsSeq = 0
// Shared unread snapshot ordering: every unread-bearing read gets a sequence,
// and only a successful snapshot newer than the applied watermark changes the
// unread count and badge. Failed reads never advance the watermark.
let notificationReadSeq = 0
let appliedNotificationReadSeq = 0
let notificationListToken = 0
let sessionDetailSeq = 0
let fleetEntrySeq = 0
let historySeq: Record<string, number> = {}
let storeGeneration = 0
const pendingStops = new Map<string, string>()
const pendingManualRuns = new Map<string, { sameHost: () => boolean; result: Promise<FleetManualRunResult> }>()

function set(next: Partial<FleetState>): void {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

function beginNotificationRead(): number {
  notificationReadSeq += 1
  return notificationReadSeq
}

function claimNotificationSnapshot(seq: number): boolean {
  if (seq <= appliedNotificationReadSeq) return false
  appliedNotificationReadSeq = seq
  return true
}

/** A successful write (or reset) fences every read started before it. */
function fenceNotificationReads(): void {
  appliedNotificationReadSeq = notificationReadSeq
  notificationListToken += 1
}

/** A confirmed write makes the previous unread count unconfirmed until a host recount. */
function invalidateUnreadAfterWrite(): void {
  fenceNotificationReads()
  set({
    notifications: { ...state.notifications, unread: null, loadingMore: false },
    unreadBadge: null
  })
}

export function subscribeFleet(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Stable snapshot for useSyncExternalStore and SSR. */
export function fleetSnapshot(): FleetState {
  return state
}

export function fleetUnreadSnapshot(): number | null {
  return state.unreadBadge
}

export function fleetLocaleSnapshot(): FleetLocale {
  return state.locale
}

export function fleetSessionsSnapshot(): FleetState['sessions'] {
  return state.sessions
}

/** Test seam: drop all fleet state and re-read the stored locale. */
export function resetFleetStore(): void {
  storeGeneration += 1
  pendingStops.clear()
  pendingManualRuns.clear()
  schedulesSeq += 1
  // A reply issued before reset must never match a new request.
  sessionsSeq += 1
  sessionDetailSeq += 1
  fenceNotificationReads()
  historySeq = {}
  state = initialState()
  for (const listener of listeners) listener()
}

function fleetPort(): FleetPort | null {
  if (typeof window === 'undefined') return null
  const scry = (window as unknown as { scry?: { fleet?: Partial<FleetPort> } }).scry
  const port = scry?.fleet
  return port && typeof port.request === 'function' ? (port as FleetPort) : null
}

async function request<R extends FleetRequest>(payload: R): Promise<FleetResult<R>> {
  const port = fleetPort()
  if (!port) {
    if (state.availability !== 'unavailable') set({ availability: 'unavailable' })
    throw new FleetUnavailableError()
  }
  if (state.availability !== 'available') set({ availability: 'available' })
  return port.request(payload)
}

function fleetFailure(error: unknown): FleetFailure {
  if (error instanceof FleetUnavailableError) return { ok: false, error: '' }
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const reason = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
    .replace(/^(?:[A-Za-z_$][\w$]*)?Error:\s+/, '')
    .trim()
  if (reason === 'model_permission_unsupported') {
    return { ok: false, code: reason, error: pickFleetCopy(state.locale).errors.modelPermission }
  }
  return { ok: false, error: reason }
}

export function fleetErrorReason(error: unknown): string {
  return fleetFailure(error).error
}

function setBusy(key: string, value: boolean): void {
  const busy = { ...state.busy }
  if (value) busy[key] = true
  else delete busy[key]
  set({ busy })
}

function newClientRequestId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
  return `${prefix}-${random}`.slice(0, 200)
}

/** Ask the Fleet view to open a tab; the view consumes it once on mount or on the next change. */
export function requestFleetEntry(tab: FleetTab): void {
  fleetEntrySeq += 1
  set({ fleetEntry: { tab, seq: fleetEntrySeq } })
}

export function consumeFleetEntry(): FleetTab | null {
  const entry = state.fleetEntry
  if (!entry) return null
  set({ fleetEntry: null })
  return entry.tab
}

export function setFleetLocale(locale: FleetLocale): void {
  if (!localeFromUnknown(locale) || state.locale === locale) return
  persistLocale(locale)
  set({ locale })
}

export function ensureFleetLoaded(): void {
  if (typeof window === 'undefined') return
  if (!fleetPort()) {
    if (state.availability !== 'unavailable') set({ availability: 'unavailable' })
    return
  }
  if (state.availability !== 'available') set({ availability: 'available' })
  ensureFleetSchedules()
  ensureFleetMachines()
  void refreshFleetUnreadBadge()
  if (state.notifications.status === 'idle') void refreshFleetNotifications()
}

/** Sidebar entry needs only the unread badge; it never opens the schedules list. */
export function ensureFleetBadge(): void {
  if (typeof window === 'undefined') return
  if (!fleetPort()) return
  if (state.availability !== 'available') set({ availability: 'available' })
  void refreshFleetUnreadBadge()
}

export function ensureFleetSchedules(): void {
  if (!fleetPort()) return
  if (state.schedules.status === 'idle') void refreshFleetSchedules()
}

export function setFleetScheduleFilter(filter: FleetScheduleFilter): void {
  if (state.schedules.filter === filter) return
  set({ schedules: { ...state.schedules, filter } })
  void refreshFleetSchedules(filter)
}

export async function refreshFleetSchedules(
  filter?: FleetScheduleFilter
): Promise<FleetActionResult<FleetSchedulePage>> {
  const effective = filter ?? state.schedules.filter
  const seq = ++schedulesSeq
  set({
    schedules: {
      ...state.schedules,
      filter: effective,
      status: 'loading',
      error: null,
      loadingMore: false
    }
  })
  try {
    const page = await request({
      op: 'schedule.list',
      state: effective,
      limit: FLEET_SCHEDULE_LIST_DEFAULT_LIMIT
    })
    if (seq !== schedulesSeq) return { ok: true, value: page }
    set({
      schedules: {
        filter: effective,
        status: 'ready',
        items: page.schedules,
        cursor: page.nextCursor,
        total: page.total,
        error: null,
        loadingMore: false
      }
    })
    return { ok: true, value: page }
  } catch (error) {
    if (seq !== schedulesSeq) return { ok: false, error: fleetErrorReason(error) }
    const reason = fleetErrorReason(error)
    set({ schedules: { ...state.schedules, status: 'error', error: reason, loadingMore: false } })
    return { ok: false, error: reason }
  }
}

export async function loadMoreFleetSchedules(): Promise<FleetActionResult<FleetSchedulePage | null>> {
  const cursor = state.schedules.cursor
  if (!cursor || state.schedules.loadingMore || state.schedules.status === 'loading') {
    return { ok: true, value: null }
  }
  const seq = schedulesSeq
  const filter = state.schedules.filter
  set({ schedules: { ...state.schedules, loadingMore: true, error: null } })
  try {
    const page = await request({
      op: 'schedule.list',
      state: filter,
      cursor,
      limit: FLEET_SCHEDULE_LIST_DEFAULT_LIMIT
    })
    if (seq !== schedulesSeq) return { ok: true, value: page }
    const seen = new Set(state.schedules.items.map((item) => item.id))
    const items = [...state.schedules.items, ...page.schedules.filter((item) => !seen.has(item.id))]
    set({
      schedules: {
        ...state.schedules,
        status: 'ready',
        items,
        cursor: page.nextCursor,
        total: page.total,
        loadingMore: false,
        error: null
      }
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (seq === schedulesSeq) {
      set({ schedules: { ...state.schedules, loadingMore: false, error: reason } })
    }
    return { ok: false, error: reason }
  }
}

export async function createFleetSchedule(draft: ScheduleDraft): Promise<FleetActionResult<Schedule>> {
  const key = fleetBusyKeys.create
  setBusy(key, true)
  try {
    const result = await request({ op: 'schedule.create', clientRequestId: newClientRequestId('create'), draft })
    const created = result.schedule
    if (state.schedules.filter !== 'all' && created.state !== state.schedules.filter) {
      set({ schedules: { ...state.schedules, filter: 'all' } })
    }
    await refreshFleetSchedules()
    return { ok: true, value: created }
  } catch (error) {
    return { ok: false, error: fleetErrorReason(error) }
  } finally {
    setBusy(key, false)
  }
}

export async function updateFleetSchedule(
  scheduleId: string,
  revision: number,
  patch: SchedulePatch
): Promise<FleetActionResult<Schedule>> {
  const key = fleetBusyKeys.update(scheduleId)
  setBusy(key, true)
  try {
    const result = await request({
      op: 'schedule.update',
      scheduleId,
      revision,
      patch,
      clientRequestId: newClientRequestId('update')
    })
    await refreshFleetSchedules()
    return { ok: true, value: result.schedule }
  } catch (error) {
    return { ok: false, error: fleetErrorReason(error) }
  } finally {
    setBusy(key, false)
  }
}

export async function setFleetScheduleState(
  schedule: Schedule,
  next: ScheduleStateInput
): Promise<FleetActionResult<Schedule>> {
  return updateFleetSchedule(schedule.id, schedule.revision, { state: next })
}

export async function deleteFleetSchedule(schedule: Schedule): Promise<FleetActionResult<true>> {
  const key = fleetBusyKeys.delete(schedule.id)
  setBusy(key, true)
  try {
    await request({
      op: 'schedule.delete',
      scheduleId: schedule.id,
      revision: schedule.revision,
      clientRequestId: newClientRequestId('delete')
    })
    schedulesSeq += 1
    historySeq[schedule.id] = (historySeq[schedule.id] ?? 0) + 1
    const histories = { ...state.histories }
    delete histories[schedule.id]
    const items = state.schedules.items.filter((item) => item.id !== schedule.id)
    const wasPresent = items.length < state.schedules.items.length
    const reload = state.schedules.status === 'loading' || (items.length === 0 && state.schedules.cursor !== null)
    set({
      schedules: {
        ...state.schedules,
        status: reload ? 'loading' : state.schedules.status,
        items,
        total: wasPresent ? Math.max(0, state.schedules.total - 1) : state.schedules.total,
        loadingMore: false
      },
      histories
    })
    // The old page may belong to a different filter or have more rows beyond
    // its cursor. The empty state has no load-more action.
    if (reload) await refreshFleetSchedules()
    return { ok: true, value: true }
  } catch (error) {
    return { ok: false, error: fleetErrorReason(error) }
  } finally {
    setBusy(key, false)
  }
}

function matchesManualRun(attempt: FleetManualRun, run: ScheduleRun): boolean {
  const prior = attempt.result?.ok ? attempt.result.value : null
  return typeof run?.id === 'string' && run.id.trim().length > 0 && run.scheduleId === attempt.scheduleId && run.trigger === 'manual' &&
    run.clientRequestId === attempt.clientRequestId && run.origin?.kind === 'user' && run.origin.surface === 'desktop' &&
    (!prior || (run.id === prior.id && prior.origin.kind === 'user' && run.origin.machineId === prior.origin.machineId))
}

const terminalStatuses = new Set<ScheduleRun['status']>(['succeeded', 'failed', 'stopped', 'skipped'])

function observeManualRun(attempt: FleetManualRun, runs: ScheduleRun[]) {
  if (attempt.result?.ok === false && attempt.result.code === 'model_permission_unsupported') return { attempt, runs }
  const prior = attempt.result?.ok ? attempt.result.value : null
  const matches = runs.filter((run) => matchesManualRun(attempt, run))
  if (matches.length !== 1) return { attempt, runs }
  // A terminal run is immutable. A late replica may still return the pre-terminal row.
  const incoming = matches[0]
  if (prior && terminalStatuses.has(prior.status)) {
    return { attempt, runs: runs.map(row => row === incoming ? prior : row) }
  }
  // Execution metadata and the stop receipt can arrive on different machines.
  // Keep both until a terminal status settles the original request.
  const value = prior?.stopReason && !incoming.stopReason && !terminalStatuses.has(incoming.status)
    ? { ...incoming, stopReason: prior.stopReason } : incoming
  return {
    attempt: { ...attempt, result: { ok: true as const, value } },
    runs: value === incoming ? runs : runs.map(row => row === incoming ? value : row)
  }
}

function trackManualRun(attempt: FleetManualRun, showNotice: boolean, receipt?: ScheduleRun): void {
  const { scheduleId } = attempt
  const history = state.histories[scheduleId]
  const runs = receipt && history
    ? history.runs.map(row => matchesManualRun(attempt, row) ? receipt : row)
    : undefined
  set({
    manualRun: showNotice ? attempt : state.manualRun,
    histories: history
      ? { ...state.histories, [scheduleId]: { ...history, manualRun: attempt, runs: runs ?? history.runs } }
      : state.histories
  })
}

function scheduleActionScope() {
  const generation = storeGeneration
  const port = fleetPort()
  const page = historySeq
  const sameHost = () => generation === storeGeneration && port === fleetPort()
  return { sameHost, samePage: () => sameHost() && page === historySeq }
}

export function runFleetScheduleNow(scheduleId: string): Promise<FleetManualRunResult> {
  const key = fleetBusyKeys.run(scheduleId)
  const pending = pendingManualRuns.get(key)
  if (pending?.sameHost()) return pending.result
  const { sameHost, samePage } = scheduleActionScope()
  // Reserve before notifying store subscribers. A second activation shares
  // the receipt, including an unknown outcome, instead of submitting again.
  let start!: (request: Promise<FleetManualRunResult>) => void
  const result = new Promise<FleetManualRunResult>(resolve => { start = resolve })
  pendingManualRuns.set(key, { sameHost, result })
  start(launchManualRun(scheduleId, samePage).finally(() => {
    if (pendingManualRuns.get(key)?.result !== result) return
    pendingManualRuns.delete(key)
    if (sameHost()) setBusy(key, false)
  }))
  return result
}

async function launchManualRun(scheduleId: string, samePage: () => boolean): Promise<FleetManualRunResult> {
  const intent = { scheduleId, clientRequestId: newClientRequestId('run') }
  const initial = { ...intent, result: null }
  trackManualRun(initial, true)
  setBusy(fleetBusyKeys.run(scheduleId), true)
  let run: ScheduleRun | undefined
  let failure: FleetFailure = { ok: false, error: '' }
  try {
    run = (await request({ op: 'schedule.run', ...intent })).run
  } catch (cause) {
    failure = fleetFailure(cause)
  }
  const foreground = state.manualRun?.scheduleId === scheduleId
  const tracked = foreground ? state.manualRun : state.histories[scheduleId]?.manualRun
  const current = tracked?.clientRequestId === intent.clientRequestId
  const { attempt } = observeManualRun(current ? tracked : initial, run ? [run] : [])
  const result = attempt.result ?? failure
  if (!samePage() || (tracked && !current)) return { ...intent, ...result }
  trackManualRun({ ...intent, result }, foreground)
  if (!result.ok && result.code === 'model_permission_unsupported') return { ...intent, ...result }
  if (foreground && result.ok) await refreshFleetSchedules()
  if (samePage() && state.histories[scheduleId]?.manualRun?.clientRequestId === intent.clientRequestId) {
    await refreshFleetHistory(scheduleId)
  }
  return { ...intent, ...result }
}

export async function stopFleetRun(scheduleId: string, runId: string): Promise<FleetActionResult<ScheduleRun> | null> {
  const key = fleetBusyKeys.stop(runId)
  const { sameHost, samePage } = scheduleActionScope()
  const clientRequestId = newClientRequestId('stop')
  pendingStops.set(key, clientRequestId)
  const current = () => samePage() && pendingStops.get(key) === clientRequestId
  setBusy(key, true)
  try {
    const { run } = await request({ op: 'schedule.stop', scheduleId, runId, clientRequestId })
    if (!current()) return null
    const history = state.histories[scheduleId]
    const foreground = state.manualRun?.scheduleId === scheduleId
    const manual = foreground ? state.manualRun : history?.manualRun
    let result: FleetActionResult<ScheduleRun> = { ok: false, error: '' }
    if (run?.id === runId && run.scheduleId === scheduleId) {
      if (manual?.result?.ok && manual.result.value.id === runId) {
        // The next first page may omit this older run. Pin the original manual
        // identity and the host's actual status before attempting the refresh.
        if (matchesManualRun(manual, run)) {
          const observed = observeManualRun(manual, [run])
          trackManualRun(observed.attempt, foreground, observed.runs[0])
          result = { ok: true, value: observed.runs[0] }
        }
      } else {
        result = { ok: true, value: run }
      }
    }
    if (history && history.status !== 'idle') await refreshFleetHistory(scheduleId)
    return current() ? result : null
  } catch (error) {
    return current() ? { ok: false, error: fleetErrorReason(error) } : null
  } finally {
    if (pendingStops.get(key) === clientRequestId) {
      pendingStops.delete(key)
      if (sameHost()) setBusy(key, false)
    }
  }
}

export function ensureFleetHistory(scheduleId: string): void {
  if (state.histories[scheduleId]?.status !== 'loading') void refreshFleetHistory(scheduleId)
}

export function releaseFleetSchedulePage(): void {
  historySeq = {}
  set({ histories: {}, manualRun: null })
}

function writeHistory(scheduleId: string, next: FleetHistoryState): void {
  const foreground = state.manualRun?.scheduleId === scheduleId
  const manual = foreground ? state.manualRun : state.histories[scheduleId]?.manualRun
  const observed = manual && next.status === 'ready'
    ? observeManualRun(manual, next.runs)
    : null
  const latest = observed?.attempt ?? manual
  set({
    histories: {
      ...state.histories,
      [scheduleId]: latest ? { ...next, runs: observed?.runs ?? next.runs, manualRun: latest } : next
    },
    manualRun: foreground ? latest : state.manualRun
  })
}

export async function refreshFleetHistory(scheduleId: string): Promise<FleetActionResult<FleetScheduleRunPage>> {
  const pageScope = historySeq
  const seq = (pageScope[scheduleId] = (pageScope[scheduleId] ?? 0) + 1)
  const previous = state.histories[scheduleId] ?? emptyHistory()
  writeHistory(scheduleId, { ...previous, status: 'loading', error: null, loadingMore: false })
  try {
    const page = await request({
      op: 'schedule.history',
      scheduleId,
      limit: FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT
    })
    if (pageScope !== historySeq || historySeq[scheduleId] !== seq) return { ok: true, value: page }
    writeHistory(scheduleId, {
      status: 'ready',
      runs: page.runs,
      cursor: page.nextCursor,
      total: page.total,
      error: null,
      loadingMore: false
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (pageScope === historySeq && historySeq[scheduleId] === seq) {
      writeHistory(scheduleId, { ...state.histories[scheduleId], status: 'error', error: reason, loadingMore: false })
    }
    return { ok: false, error: reason }
  }
}

export async function loadMoreFleetHistory(
  scheduleId: string
): Promise<FleetActionResult<FleetScheduleRunPage | null>> {
  const current = state.histories[scheduleId]
  if (!current || !current.cursor || current.loadingMore || current.status === 'loading') {
    return { ok: true, value: null }
  }
  const pageScope = historySeq
  const seq = pageScope[scheduleId] ?? 0
  writeHistory(scheduleId, { ...current, loadingMore: true, error: null })
  try {
    const page = await request({
      op: 'schedule.history',
      scheduleId,
      cursor: current.cursor,
      limit: FLEET_SCHEDULE_HISTORY_DEFAULT_LIMIT
    })
    if (pageScope !== historySeq || historySeq[scheduleId] !== seq) return { ok: true, value: page }
    const latest = state.histories[scheduleId] ?? current
    const seen = new Set(latest.runs.map((run) => run.id))
    writeHistory(scheduleId, {
      ...latest,
      status: 'ready',
      runs: [...latest.runs, ...page.runs.filter((run) => !seen.has(run.id))],
      cursor: page.nextCursor,
      total: page.total,
      error: null,
      loadingMore: false
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (pageScope === historySeq && historySeq[scheduleId] === seq) {
      const latest = state.histories[scheduleId] ?? current
      writeHistory(scheduleId, { ...latest, loadingMore: false, error: reason })
    }
    return { ok: false, error: reason }
  }
}

export function ensureFleetMachines(): void {
  if (!fleetPort()) return
  if (state.machines.status === 'idle') void refreshFleetMachines()
}

export async function refreshFleetMachines(): Promise<FleetActionResult<MachineSummary[]>> {
  set({ machines: { ...state.machines, status: 'loading', error: null } })
  try {
    const result = await request({ op: 'machine.list' })
    set({ machines: { status: 'ready', items: result.machines, error: null } })
    return { ok: true, value: result.machines }
  } catch (error) {
    const reason = fleetErrorReason(error)
    set({ machines: { ...state.machines, status: 'error', error: reason } })
    return { ok: false, error: reason }
  }
}

export function ensureFleetSessions(): void {
  if (!fleetPort()) return
  if (state.sessions.status === 'idle') void refreshFleetSessions()
}

export async function refreshFleetSessions(): Promise<FleetActionResult<FleetSessionListPage>> {
  const seq = ++sessionsSeq
  const previous = state.sessions
  set({ sessions: { ...previous, status: 'loading', error: null, loadingMore: false } })
  try {
    const page = await request({ op: 'session.list', limit: FLEET_SESSION_LIST_DEFAULT_LIMIT })
    if (seq !== sessionsSeq) return { ok: true, value: page }
    set({
      sessions: {
        status: 'ready',
        items: page.sessions,
        cursor: page.nextCursor,
        total: page.total,
        error: null,
        loadingMore: false
      }
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (seq === sessionsSeq) {
      set({ sessions: { ...state.sessions, status: 'error', error: reason, loadingMore: false } })
    }
    return { ok: false, error: reason }
  }
}

export async function loadMoreFleetSessions(): Promise<FleetActionResult<FleetSessionListPage | null>> {
  const cursor = state.sessions.cursor
  if (!cursor || state.sessions.loadingMore || state.sessions.status === 'loading') {
    return { ok: true, value: null }
  }
  const seq = sessionsSeq
  set({ sessions: { ...state.sessions, loadingMore: true, error: null } })
  try {
    const page = await request({
      op: 'session.list',
      cursor,
      limit: FLEET_SESSION_LIST_DEFAULT_LIMIT
    })
    if (seq !== sessionsSeq) return { ok: true, value: page }
    const seen = new Set(state.sessions.items.map((row) => row.sessionKey))
    set({
      sessions: {
        ...state.sessions,
        status: 'ready',
        items: [...state.sessions.items, ...page.sessions.filter((row) => !seen.has(row.sessionKey))],
        cursor: page.nextCursor,
        total: page.total,
        error: null,
        loadingMore: false
      }
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (seq === sessionsSeq) {
      set({ sessions: { ...state.sessions, loadingMore: false, error: reason } })
    }
    return { ok: false, error: reason }
  }
}

export async function openFleetSession(
  sessionKey: string,
  machineId: string | null = null
): Promise<FleetActionResult<FleetSessionReadPage>> {
  const seq = ++sessionDetailSeq
  set({
    sessionDetail: {
      sessionKey,
      machineId,
      status: 'loading',
      page: null,
      error: null,
      olderError: null,
      loadingOlder: false
    }
  })
  try {
    const page = await request({
      op: 'session.read',
      sessionKey,
      ...(machineId ? { machineId } : {}),
      view: 'turns',
      limit: FLEET_SESSION_READ_DEFAULT_LIMIT
    })
    if (seq !== sessionDetailSeq) return { ok: true, value: page }
    set({
      sessionDetail: {
        sessionKey,
        machineId,
        status: 'ready',
        page,
        error: null,
        olderError: null,
        loadingOlder: false
      }
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (seq === sessionDetailSeq) {
      set({
        sessionDetail: {
          sessionKey,
          machineId,
          status: 'error',
          page: null,
          error: reason,
          olderError: null,
          loadingOlder: false
        }
      })
    }
    return { ok: false, error: reason }
  }
}

export function closeFleetSession(): void {
  sessionDetailSeq += 1
  set({ sessionDetail: null })
}

export async function loadOlderFleetSession(): Promise<FleetActionResult<FleetSessionReadPage | null>> {
  const detail = state.sessionDetail
  if (!detail || detail.status !== 'ready' || !detail.page || !detail.page.hasMore || detail.loadingOlder) {
    return { ok: true, value: null }
  }
  if (detail.page.items.length === 0) return { ok: true, value: null }
  const beforeSeq = Math.min(...detail.page.items.map((item) => item.seq))
  const seq = sessionDetailSeq
  set({ sessionDetail: { ...detail, loadingOlder: true, olderError: null } })
  try {
    const older = await request({
      op: 'session.read',
      sessionKey: detail.sessionKey,
      ...(detail.machineId ? { machineId: detail.machineId } : {}),
      view: 'turns',
      beforeSeq,
      limit: FLEET_SESSION_READ_DEFAULT_LIMIT
    })
    if (seq !== sessionDetailSeq) return { ok: true, value: older }
    const current = state.sessionDetail
    if (!current || !current.page) return { ok: true, value: older }
    const seen = new Set(current.page.items.map((item) => item.itemId))
    const merged = [...older.items.filter((item) => !seen.has(item.itemId)), ...current.page.items].sort(
      (left, right) => left.seq - right.seq
    )
    set({
      sessionDetail: {
        ...current,
        page: { ...current.page, items: merged, nextSeq: older.nextSeq, hasMore: older.hasMore, session: older.session },
        loadingOlder: false,
        olderError: null
      }
    })
    return { ok: true, value: older }
  } catch (error) {
    const reason = fleetErrorReason(error)
    const current = state.sessionDetail
    if (seq === sessionDetailSeq && current) {
      set({ sessionDetail: { ...current, loadingOlder: false, olderError: reason } })
    }
    return { ok: false, error: reason }
  }
}

export function ensureFleetNotifications(): void {
  if (!fleetPort()) return
  if (state.notifications.status === 'idle') void refreshFleetNotifications()
}

export function setFleetNotificationsUnreadOnly(unreadOnly: boolean): void {
  if (state.notifications.unreadOnly === unreadOnly) return
  set({ notifications: { ...state.notifications, unreadOnly } })
  void refreshFleetNotifications()
}

export async function refreshFleetNotifications(): Promise<FleetActionResult<FleetNotificationPage>> {
  const token = ++notificationListToken
  const seq = beginNotificationRead()
  const unreadOnly = state.notifications.unreadOnly
  set({ notifications: { ...state.notifications, status: 'loading', error: null, loadingMore: false } })
  try {
    const page = await request({
      op: 'notification.list',
      ...(unreadOnly ? { unreadOnly: true } : {}),
      limit: FLEET_NOTIFICATION_LIST_MAX_LIMIT
    })
    const { notifications: items, nextCursor, total, unread } = page
    const unreadFresh = claimNotificationSnapshot(seq)
    if (token !== notificationListToken) {
      if (unreadFresh) {
        set({
          unreadBadge: unread,
          notifications: { ...state.notifications, unread }
        })
      }
      return { ok: true, value: page }
    }
    set({
      notifications: {
        ...state.notifications,
        unreadOnly,
        status: 'ready',
        items,
        cursor: nextCursor,
        total,
        unread: unreadFresh ? unread : state.notifications.unread,
        error: null,
        loadingMore: false
      },
      ...(unreadFresh ? { unreadBadge: unread } : {})
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (token === notificationListToken) {
      set({ notifications: { ...state.notifications, status: 'error', error: reason, loadingMore: false } })
    }
    return { ok: false, error: reason }
  }
}

export async function loadMoreFleetNotifications(): Promise<FleetActionResult<FleetNotificationPage | null>> {
  const cursor = state.notifications.cursor
  if (!cursor || state.notifications.loadingMore || state.notifications.status === 'loading') {
    return { ok: true, value: null }
  }
  const token = notificationListToken
  const seq = beginNotificationRead()
  const unreadOnly = state.notifications.unreadOnly
  set({ notifications: { ...state.notifications, loadingMore: true, error: null } })
  try {
    const page = await request({
      op: 'notification.list',
      ...(unreadOnly ? { unreadOnly: true } : {}),
      cursor,
      limit: FLEET_NOTIFICATION_LIST_MAX_LIMIT
    })
    const { notifications: pageItems, nextCursor, total, unread } = page
    const unreadFresh = claimNotificationSnapshot(seq)
    if (token !== notificationListToken) {
      if (unreadFresh) {
        set({
          unreadBadge: unread,
          notifications: { ...state.notifications, unread }
        })
      }
      return { ok: true, value: page }
    }
    const seen = new Set(state.notifications.items.map((item) => item.id))
    set({
      notifications: {
        ...state.notifications,
        status: 'ready',
        items: [...state.notifications.items, ...pageItems.filter((item) => !seen.has(item.id))],
        cursor: nextCursor,
        total,
        unread: unreadFresh ? unread : state.notifications.unread,
        error: null,
        loadingMore: false
      },
      ...(unreadFresh ? { unreadBadge: unread } : {})
    })
    return { ok: true, value: page }
  } catch (error) {
    const reason = fleetErrorReason(error)
    if (token === notificationListToken) {
      set({ notifications: { ...state.notifications, loadingMore: false, error: reason } })
    }
    return { ok: false, error: reason }
  }
}

export async function refreshFleetUnreadBadge(): Promise<FleetActionResult<number>> {
  const seq = beginNotificationRead()
  try {
    const page = await request({ op: 'notification.list', unreadOnly: true, limit: 1 })
    const unread = page.unread
    if (!claimNotificationSnapshot(seq)) return { ok: true, value: unread }
    set({
      unreadBadge: unread,
      notifications: { ...state.notifications, unread }
    })
    return { ok: true, value: unread }
  } catch (error) {
    // Keep the last confirmed count: a failed read is not evidence of zero unread.
    return { ok: false, error: fleetErrorReason(error) }
  }
}

function applyReadResult(returned: FleetNotification[], items: FleetNotification[]): FleetNotification[] {
  const byId = new Map(returned.map((item) => [item.id, item]))
  return items.map((item) => byId.get(item.id) ?? item)
}

export async function markFleetNotificationRead(notificationId: string): Promise<FleetActionResult<FleetNotification[]>> {
  const key = fleetBusyKeys.read(notificationId)
  setBusy(key, true)
  try {
    const result = await request({ op: 'notification.read', ids: [notificationId] })
    const wasLoading = state.notifications.status === 'loading'
    const wasUnreadOnly = state.notifications.unreadOnly
    fenceNotificationReads()
    const items = applyReadResult(result.notifications, state.notifications.items)
    const before = state.notifications.items.find((item) => item.id === notificationId)
    const after = items.find((item) => item.id === notificationId)
    const newlyRead =
      before !== undefined && before.readAt === null && after !== undefined && after.readAt !== null
    const nextItems = wasUnreadOnly ? items.filter((item) => item.readAt === null) : items
    const total =
      wasUnreadOnly && newlyRead ? Math.max(0, state.notifications.total - 1) : state.notifications.total
    set({
      notifications: {
        ...state.notifications,
        status: wasLoading ? 'loading' : state.notifications.status,
        items: nextItems,
        total,
        unread: null,
        loadingMore: false
      },
      unreadBadge: null
    })
    // A write keeps the count unknown until the host confirms it again; also a
    // loading list may belong to the previous filter, so re-read that filter.
    if (wasLoading || wasUnreadOnly) await refreshFleetNotifications()
    else await refreshFleetUnreadBadge()
    return { ok: true, value: result.notifications }
  } catch (error) {
    return { ok: false, error: fleetErrorReason(error) }
  } finally {
    setBusy(key, false)
  }
}

const MARK_ALL_PAGE_LIMIT = 10

export async function markAllFleetNotificationsRead(): Promise<FleetActionResult<number>> {
  const key = fleetBusyKeys.readAll
  setBusy(key, true)
  let wrote = false
  try {
    const ids: string[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    // Read up to 10 pages (1000 unread) in one pass; remaining unread stay visible and can be marked again.
    for (let page = 0; page < MARK_ALL_PAGE_LIMIT; page += 1) {
      const result = await request({
        op: 'notification.list',
        unreadOnly: true,
        limit: FLEET_NOTIFICATION_LIST_MAX_LIMIT,
        ...(cursor ? { cursor } : {})
      })
      for (const item of result.notifications) {
        if (item.readAt === null && !seen.has(item.id)) {
          seen.add(item.id)
          ids.push(item.id)
        }
      }
      if (!result.nextCursor || result.notifications.length === 0) break
      cursor = result.nextCursor
    }
    for (let index = 0; index < ids.length; index += FLEET_MAX_NOTIFICATION_IDS) {
      await request({ op: 'notification.read', ids: ids.slice(index, index + FLEET_MAX_NOTIFICATION_IDS) })
      wrote = true
      invalidateUnreadAfterWrite()
    }
    await refreshFleetNotifications()
    await refreshFleetUnreadBadge()
    return { ok: true, value: ids.length }
  } catch (error) {
    // Only a confirmed batch makes the previous count stale; a failure before
    // any write keeps the last confirmed snapshot instead of inventing an unknown.
    if (wrote) invalidateUnreadAfterWrite()
    await refreshFleetNotifications()
    await refreshFleetUnreadBadge()
    return { ok: false, error: fleetErrorReason(error) }
  } finally {
    setBusy(key, false)
  }
}
