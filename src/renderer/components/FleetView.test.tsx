import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  FleetNotification,
  FleetRequest,
  FleetSessionListRow,
  FleetSessionReadPage,
  MachineSummary,
  Schedule,
  ScheduleRun
} from '@shared/fleet'
import { pickFleetCopy } from '../constants/fleet-copy'
import {
  fleetSnapshot,
  loadMoreFleetHistory,
  loadMoreFleetNotifications,
  loadMoreFleetSchedules,
  loadMoreFleetSessions,
  markAllFleetNotificationsRead,
  markFleetNotificationRead,
  openFleetSession,
  refreshFleetHistory,
  refreshFleetNotifications,
  refreshFleetSchedules,
  refreshFleetSessions,
  refreshFleetUnreadBadge,
  requestFleetEntry,
  resetFleetStore,
  runFleetScheduleNow,
  setFleetLocale,
  setFleetNotificationsUnreadOnly,
  stopFleetRun
} from '../fleet-store'
import { draftFromFleetForm, duplicateScheduleDraft, fleetFormFromSchedule, formatDateTime, localDateTimeValue, toggleFleetDependency } from '../fleet-form'
import { beginScheduleNotice, FleetScheduleNotice, FleetView, noticeAfterScheduleDeletion, type ScheduleNotice } from './FleetView'
import { FleetNotificationCenter } from './FleetNotificationCenter'
import { FleetScheduleCard, FleetScheduleHistory } from './FleetScheduleCard'
import { FleetScheduleEditor } from './FleetScheduleEditor'
import { FleetSessionsPanel } from './FleetSessionsPanel'
import { Sidebar } from './Sidebar'

const zh = pickFleetCopy('zh')
const en = pickFleetCopy('en')
const request = vi.fn<(req: FleetRequest) => Promise<unknown>>()
const storage = new Map<string, string>()

function installWindow(withFleet = true): void {
  vi.stubGlobal('window', {
    scry: withFleet ? { fleet: { request } } : {},
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) }
    }
  })
}

function scheduleFixture(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch_1',
    name: '夜间检查',
    prompt: '检查仓库状态并总结风险',
    state: 'active',
    revision: 3,
    strict: true,
    trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' },
    placement: { mode: 'prefer', machineIds: ['mac1'] },
    models: {
      preferred: { provider: 'claude', model: 'sonnet', effort: 'high' },
      fallbacks: [{ provider: 'codex', model: 'gpt-5' }]
    },
    notification: { policy: 'always', channels: ['desktop', 'center'] },
    overlap: 'queue_once',
    dependsOn: ['sch_0'],
    origin: { kind: 'user', surface: 'desktop' },
    createdAt: Date.UTC(2026, 11, 24, 1, 0),
    updatedAt: Date.UTC(2026, 11, 24, 2, 0),
    nextRunAt: Date.UTC(2026, 11, 25, 1, 0),
    ...overrides
  }
}

function runFixture(overrides: Partial<ScheduleRun> = {}): ScheduleRun {
  return {
    id: 'run_1',
    scheduleId: 'sch_1',
    trigger: 'scheduled',
    status: 'succeeded',
    scheduledFor: Date.UTC(2026, 11, 24, 1, 0),
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt: Date.UTC(2026, 11, 24, 1, 0),
    startedAt: Date.UTC(2026, 11, 24, 1, 0, 5),
    endedAt: Date.UTC(2026, 11, 24, 1, 2, 0),
    machineId: 'mac1',
    machineReason: 'fallback',
    sessionKey: 'native:abc',
    runId: 'scry_run_1',
    model: { provider: 'claude', model: 'sonnet', effort: 'high' },
    stopReason: null,
    error: null,
    clientRequestId: 'run-1',
    origin: { kind: 'schedule', scheduleId: 'sch_1', runId: 'run_1' },
    ...overrides
  }
}

function notificationFixture(overrides: Partial<FleetNotification> = {}): FleetNotification {
  return {
    id: 'n1',
    kind: 'schedule_run',
    severity: 'failure',
    title: '夜间检查失败',
    body: '目标机器离线',
    scheduleId: 'sch_1',
    runId: 'run_1',
    sessionKey: 'native:abc',
    channels: ['desktop', 'center'],
    createdAt: Date.UTC(2026, 11, 24, 1, 0),
    readAt: null,
    ...overrides
  }
}

function sessionRowFixture(overrides: Partial<FleetSessionListRow> = {}): FleetSessionListRow {
  return {
    sessionKey: 'native:abc',
    title: '夜间检查会话',
    provider: 'claude',
    profile: 'default',
    cwd: '/srv/scry',
    activeRunId: null,
    lastRunOutcome: 'completed',
    pendingQuestions: 0,
    revSeq: 12,
    machineId: 'mac1',
    ...overrides
  }
}

function machineFixture(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: 'mac1',
    name: 'Mac 1',
    platform: 'macos',
    availability: 'available',
    paired: true,
    lastSeenAt: 1_000,
    ...overrides
  }
}

const emptyHistory = { status: 'ready' as const, runs: [], cursor: null, total: 0, error: null, loadingMore: false }

function renderEditor(schedule: Schedule | null, extra: { machines?: MachineSummary[]; machinesError?: string | null; schedules?: Schedule[]; copy?: typeof zh } = {}): string {
  return renderToStaticMarkup(
    <FleetScheduleEditor
      schedule={schedule}
      schedules={extra.schedules ?? (schedule ? [schedule] : [])}
      machines={extra.machines ?? []}
      machinesError={extra.machinesError ?? null}
      copy={extra.copy ?? zh}
      onSubmit={async () => null}
      onClose={() => {}}
    />
  )
}

beforeEach(() => {
  storage.clear()
  request.mockReset()
  installWindow()
  resetFleetStore()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetFleetStore()
})

describe('fleet schedules view', () => {
  it('keeps completed schedules runnable, copyable, inspectable and deletable but not editable', async () => {
    const schedule = scheduleFixture({ state: 'completed', nextRunAt: null })
    request.mockResolvedValueOnce({ schedules: [schedule], nextCursor: null, total: 1 })
    await refreshFleetSchedules('completed')
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain('data-state="completed"')
    expect(html).not.toContain(zh.card.edit)
    for (const action of [zh.card.runNow, zh.card.duplicate, zh.card.history, zh.card.delete]) expect(html).toContain(action)
  })

  it.each(['toggle', 'duplicate', 'save'] as const)('reports an exhausted schedule returned by the host on %s', (action) => {
    const schedule = scheduleFixture({ state: 'completed', nextRunAt: null, trigger: { kind: 'once', at: 1000 } })
    const html = renderToStaticMarkup(
      <FleetScheduleNotice notice={{ schedule, action }} manualRun={null} copy={zh} onClose={() => {}} />
    )
    expect(html).toContain('没有下一次自动运行')
    expect(html).not.toContain(zh.card.resumeDone(schedule.name))
    expect(html).not.toContain(zh.card.duplicateDone(schedule.name))
    expect(html).not.toContain(zh.editor.saved)
    expect(html).toContain('role="alert"')
  })

  it.each(['active', 'paused'] as const)('announces the actual %s state returned for a toggle', (state) => {
    const schedule = scheduleFixture({ state })
    const html = renderToStaticMarkup(
      <FleetScheduleNotice notice={{ schedule, action: 'toggle' }} manualRun={null} copy={en} onClose={() => {}} />
    )
    expect(html).toContain(state === 'active' ? en.card.resumeDone(schedule.name) : en.card.pauseDone(schedule.name))
    expect(html).toContain('role="status"')
  })

  it('opens an expired copy as a new schedule with an editable time and the original task contents', () => {
    const source = scheduleFixture({ state: 'completed', nextRunAt: null, trigger: { kind: 'once', at: Date.now() - 60_000 } })
    const initialDraft = duplicateScheduleDraft(source, zh)
    const html = renderToStaticMarkup(
      <FleetScheduleEditor schedule={null} initialDraft={initialDraft} schedules={[source]} machines={[]} machinesError={null}
        copy={zh} onSubmit={async () => null} onClose={() => {}} />
    )
    expect(html).toContain(zh.editor.submitCreate)
    expect(html).toContain(initialDraft.name)
    expect(html).toContain(source.prompt)
    expect(html).toMatch(/<input[^>]+type="datetime-local"[^>]+aria-invalid="true"/)
    expect(html).toContain(zh.validation.onceFuture)
    const errorId = html.match(/<input[^>]+type="datetime-local"[^>]+aria-describedby="([^"]+)"/)?.[1]
    expect(errorId).toBeTruthy()
    expect(html).toMatch(new RegExp(`id="${errorId}"[^>]*role="alert">${zh.validation.onceFuture}`))
  })

  it('keeps dependencies outside the completed filter identifiable and removable in a copy', () => {
    const source = scheduleFixture({ state: 'completed', nextRunAt: null, trigger: { kind: 'once', at: Date.now() - 60_000 },
      dependsOn: ['active-elsewhere', 'deleted-elsewhere', 'visible'] })
    const visible = scheduleFixture({ id: 'visible', name: '可见计划', state: 'completed' })
    const initialDraft = duplicateScheduleDraft(source, zh)
    const html = renderToStaticMarkup(
      <FleetScheduleEditor schedule={null} initialDraft={initialDraft} schedules={[source, visible]} machines={[]} machinesError={null}
        copy={zh} onSubmit={async () => null} onClose={() => {}} />
    )
    const options = html.match(/<label class="fleet-check"><input type="checkbox"[^>]*checked=""[^>]*>.*?<\/label>/g) ?? []
    for (const id of ['active-elsewhere', 'deleted-elsewhere']) {
      const [option] = options.filter(label => label.includes(`>${id}<`))
      expect(option).toBeDefined()
      expect(option).not.toContain('disabled')
      expect(option).toContain('不在当前列表')
      expect(option).toContain(zh.dependencies.idLabel)
    }
    expect(options.filter(label => label.includes('可见计划'))).toHaveLength(1)
    const form = fleetFormFromSchedule(initialDraft)
    const now = new Date(2026, 4, 18, 12).getTime()
    form.trigger.onceAt = localDateTimeValue(now + 3_600_000)
    expect(draftFromFleetForm(form, zh, now).draft?.dependsOn).toEqual(source.dependsOn)
    const edited = toggleFleetDependency(form, 'deleted-elsewhere', false)
    expect(draftFromFleetForm(edited, zh, now).draft?.dependsOn).toEqual(['active-elsewhere', 'visible'])
    expect(source.dependsOn).toEqual(['active-elsewhere', 'deleted-elsewhere', 'visible'])
  })

  it('also exposes an unavailable dependency when editing the only schedule on the page', () => {
    const schedule = scheduleFixture({ dependsOn: ['unlisted-plan'] })
    const html = renderEditor(schedule, { copy: en })
    expect(html).toContain('unlisted-plan')
    expect(html).not.toContain(en.dependencies.empty)
  })

  it('does not let a late reply replace a newer failure or reappear after a page change', () => {
    let notice: ScheduleNotice | null = null
    const set: Parameters<typeof beginScheduleNotice>[0] = next => {
      notice = typeof next === 'function' ? next(notice) : next
    }
    const schedule = scheduleFixture({ state: 'paused' })
    const first = beginScheduleNotice(set, schedule.id)
    set(null)
    first({ schedule, action: 'toggle' })
    expect(notice).toBeNull()
    const late = beginScheduleNotice(set, schedule.id)
    const stop = beginScheduleNotice(set, schedule.id)
    const failure = { tone: 'bad' as const, text: zh.card.stopFailed('timeout') }
    stop(failure)
    late({ schedule, action: 'duplicate' })
    expect(notice).toEqual(failure)
  })

  it('retires the manual-run suggestion only when its own schedule has been deleted', () => {
    const schedule = scheduleFixture({ state: 'completed', nextRunAt: null })
    const notice = { schedule, action: 'toggle' as const }
    expect(noticeAfterScheduleDeletion(notice, 'unrelated')).toEqual(notice)
    expect(noticeAfterScheduleDeletion(notice, schedule.id)).toBeNull()
    const manual = { manualName: schedule.name }
    expect(noticeAfterScheduleDeletion(manual, schedule.id)).toEqual(manual)
  })

  it('renders a schedule with trigger, next run, policy summaries and actions in Chinese', async () => {
    const schedule = scheduleFixture()
    request.mockResolvedValueOnce({ schedules: [schedule], nextCursor: null, total: 1 })
    await refreshFleetSchedules()
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain(zh.page.title)
    expect(html).toContain(zh.page.tabs.schedules)
    expect(html).toContain(zh.page.tabs.sessions)
    expect(html).toContain(zh.page.tabs.notifications)
    expect(html).toContain(zh.page.newSchedule)
    expect(html).toContain('<h3>夜间检查</h3>')
    expect(html).toContain(zh.states.active)
    expect(html).toContain('每天 09:00（Asia/Shanghai）')
    expect(html).toContain(formatDateTime(schedule.nextRunAt!, zh, 'Asia/Shanghai'))
    expect(html).toContain('工作区：github.com/acme/scry @ main')
    expect(html).toContain('机器：优先 · mac1')
    expect(html).toContain('模型：claude/sonnet +1')
    expect(html).toContain('总是 · 桌面通知 / 通知中心')
    expect(html).toContain('排队一次 · 严格防重已开启 · 依赖 1 个计划')
    expect(html).toContain(zh.card.runNow)
    expect(html).toContain(zh.card.pause)
    expect(html).toContain(zh.card.edit)
    expect(html).toContain(zh.card.duplicate)
    expect(html).toContain(zh.card.history)
    expect(html).toContain(`aria-label="${zh.card.delete}"`)
    expect(html).toContain('检查仓库状态并总结风险')
    expect(html).toContain(zh.filters.all)
    expect(html).toContain(zh.filters.active)
    expect(html).toContain(zh.filters.paused)
    expect(html).toContain(zh.filters.completed)
  })

  it('keeps schedules visible with a retry when loading more fails', async () => {
    request
      .mockResolvedValueOnce({ schedules: [scheduleFixture()], nextCursor: 'c1', total: 2 })
      .mockRejectedValueOnce(new Error('page offline'))
    await refreshFleetSchedules()
    const result = await loadMoreFleetSchedules()
    expect(result).toEqual({ ok: false, error: 'page offline' })
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain('<h3>夜间检查</h3>')
    expect(html).toContain(zh.list.readFailedDetail('page offline'))
    expect(html).toContain(zh.common.retry)
  })

  it('switches every visible label to English with the locale toggle', async () => {
    request.mockResolvedValueOnce({ schedules: [scheduleFixture()], nextCursor: null, total: 1 })
    await refreshFleetSchedules()
    setFleetLocale('en')
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain(en.page.title)
    expect(html).toContain(en.page.tabs.notifications)
    expect(html).toContain(en.page.newSchedule)
    expect(html).toContain(en.states.active)
    expect(html).toContain('Daily at 09:00 (Asia/Shanghai)')
    expect(html).toContain('Workspace: github.com/acme/scry @ main')
    expect(html).toContain('Machines: Prefer · mac1')
    expect(html).toContain('Model: claude/sonnet +1')
    expect(html).toContain('Always · Desktop / Notification center')
    expect(html).toContain('Queue once · Strict dedupe on · 1 dependency')
    expect(html).toContain(en.card.runNow)
    expect(html).toContain(en.card.pause)
    expect(html).toContain('中文')
    expect(html).toContain('English')
    expect(html).not.toContain('新建定时任务')
  })

  it('shows empty, filtered-empty and error states with one next action', async () => {
    request.mockResolvedValueOnce({ schedules: [], nextCursor: null, total: 0 })
    await refreshFleetSchedules()
    const empty = renderToStaticMarkup(<FleetView />)
    expect(empty).toContain(zh.list.emptyTitle)
    expect(empty).toContain(zh.list.emptyDetail)
    expect(empty).toContain(zh.list.createFirst)

    request.mockResolvedValueOnce({ schedules: [], nextCursor: null, total: 0 })
    await refreshFleetSchedules('paused')
    const filtered = renderToStaticMarkup(<FleetView />)
    expect(filtered).toContain(zh.list.emptyFilteredTitle)
    expect(filtered).toContain(zh.filters.all)

    request.mockRejectedValueOnce(new Error('daemon offline'))
    await refreshFleetSchedules('all')
    const failed = renderToStaticMarkup(<FleetView />)
    expect(failed).toContain(zh.list.readFailedTitle)
    expect(failed).toContain('daemon offline')
    expect(failed).toContain(zh.common.retry)
  })

  it('explains when the host has no fleet port instead of showing fake controls', () => {
    installWindow(false)
    resetFleetStore()
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain(zh.page.unavailableTitle)
    expect(html).toContain(zh.page.unavailableDetail)
    expect(html).toContain('disabled=""')
    expect(html).not.toContain(zh.card.runNow)
  })

  it('opens the sessions tab and detail when a scheduled session was requested from outside', async () => {
    const summary = {
      sessionKey: 'native:abc',
      title: '夜间检查会话',
      provider: 'claude',
      profile: null,
      cwd: '/srv/scry',
      activeRunId: null,
      status: 'idle',
      machineId: 'mac1'
    }
    request.mockResolvedValueOnce({
      session: summary,
      items: [
        {
          itemId: 'native:abc:1',
          seq: 1,
          ordinal: 1,
          author: 'user',
          origin: 'local',
          delivery: 'recorded',
          outcome: null,
          text: '开始检查',
          textTruncated: false,
          nextTextOffset: null
        }
      ],
      nextSeq: null,
      hasMore: false
    })
    requestFleetEntry('sessions')
    await openFleetSession('native:abc', 'mac1')
    const html = renderToStaticMarkup(<FleetView />)
    expect(html).toContain(`id="fleet-tab-sessions"`)
    expect(html).toMatch(/id="fleet-tab-sessions"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="fleet-tab-sessions"/)
    expect(html).toContain(zh.sessions.detail.title)
    expect(html).toContain('开始检查')
    expect(html).toContain(zh.sessions.detail.back)
  })
})

describe('fleet schedule editor', () => {
  it('renders a create form with common rules and a live next-run preview', () => {
    const html = renderEditor(null, { machines: [machineFixture()] })
    expect(html).toContain(zh.editor.createTitle)
    expect(html).toContain(zh.editor.submitCreate)
    for (const kind of Object.values(zh.trigger.kinds)) expect(html).toContain(kind)
    expect(html).toContain(zh.editor.sections.workspace)
    expect(html).toContain(zh.editor.sections.placement)
    expect(html).toContain(zh.editor.sections.models)
    expect(html).toContain(zh.editor.sections.dependencies)
    expect(html).toContain(zh.editor.sections.overlap)
    expect(html).toContain(zh.editor.sections.notification)
    expect(html).toContain('class="fleet-preview-list"')
    expect((html.match(/<li>/g) ?? []).length).toBeGreaterThanOrEqual(4)
    expect(html).toContain(zh.editor.namePlaceholder)
    expect(html).toContain(zh.editor.promptPlaceholder)
  })

  it.each([
    ['once', scheduleFixture({ trigger: { kind: 'once', at: new Date(2026, 11, 25, 9, 30).getTime() } }), 'type="datetime-local"'],
    ['interval', scheduleFixture({ trigger: { kind: 'interval', everyMs: 7_200_000, anchorAt: new Date(2026, 11, 25, 8, 0).getTime() } }), 'value="2"'],
    ['weekly', scheduleFixture({ trigger: { kind: 'cron', expression: '30 8 * * 1', timezone: 'UTC' } }), '<option value="1" selected="">'],
    ['monthly', scheduleFixture({ trigger: { kind: 'cron', expression: '0 7 15 * *', timezone: 'UTC' } }), 'value="15"'],
    ['cron', scheduleFixture({ trigger: { kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' } }), 'value="*/15 * * * *"']
  ])('renders the %s trigger rule from an existing schedule', (_kind, schedule, expected) => {
    const html = renderEditor(schedule)
    expect(html).toContain(zh.editor.editTitle)
    expect(html).toContain(zh.editor.submitEdit)
    expect(html).toContain('value="夜间检查"')
    expect(html).toContain(expected)
    if (_kind === 'weekly') expect(html).toContain('value="08:30"')
  })

  it('shows the local datetime input for a once trigger and keeps 6-field cron as an unpublishable expression', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 25, 8, 0, 0))
    try {
      const at = new Date(2026, 11, 25, 9, 30).getTime()
      const once = renderEditor(scheduleFixture({ trigger: { kind: 'once', at } }))
      expect(once).toContain(`value="${localDateTimeValue(at)}"`)
      expect(once).toMatch(/<li>\d{4}\/\d{2}\/\d{2} 09:30<\/li>/)
      const sixField = renderEditor(scheduleFixture({ trigger: { kind: 'cron', expression: '0 0 9 * * *', timezone: 'UTC' } }))
      expect(sixField).toContain('value="0 0 9 * * *"')
      expect(sixField).toContain(zh.trigger.cronHint)
      expect(sixField).toContain(zh.trigger.previewUnavailable)
      expect(sixField).not.toContain('class="fleet-preview-list"')
      expect(sixField).not.toContain(zh.validation.cronFields)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders workspace, placement, models, dependencies and notification choices from the schedule', () => {
    const schedule = scheduleFixture({
      workspace: { kind: 'machine_paths', paths: { mac1: '/srv/scry' }, branch: 'main' },
      placement: { mode: 'prefer', machineIds: ['mac1', 'mac2'] },
      notification: { policy: 'failure', channels: ['center'] }
    })
    const other = scheduleFixture({ id: 'sch_2', name: '早间检查' })
    const html = renderEditor(schedule, { schedules: [schedule, other], machines: [machineFixture()] })
    expect(html).toContain('value="mac1"')
    expect(html).toContain('value="/srv/scry"')
    expect(html).toContain('value="main"')
    expect(html).toContain('Mac 1（mac1）· 可用')
    expect(html).toContain('fleet-machine-chip')
    expect(html).toContain(zh.placement.removeMachine('mac2'))
    expect(html).toContain('value="sonnet"')
    expect(html).toContain('value="high"')
    expect(html).toContain(zh.models.fallback(0))
    expect(html).toContain('value="gpt-5"')
    expect(html).toContain(zh.dependencies.option('早间检查'))
    expect(html).not.toContain(zh.dependencies.option('夜间检查'))
    expect(html).toContain(zh.notification.channelLabels.center)
  })

  it('locks channels for the never policy and shows machine read failures', () => {
    const schedule = scheduleFixture({ notification: { policy: 'never', channels: [] }, placement: { mode: 'fixed', machineIds: ['mac1'] } })
    const html = renderEditor(schedule, { machinesError: 'machine list failed' })
    expect(html).toContain(zh.notification.channelsLocked)
    expect(html).toContain(zh.placement.machinesReadFailed('machine list failed'))
    expect(html).toContain(zh.placement.noMachines)
    expect(html).toMatch(/<fieldset class="fleet-fieldset" disabled="">/)
    expect(html).toContain(zh.overlap.options.queue_once)
  })

  it('renders the editor in English when the locale is English', () => {
    const html = renderEditor(scheduleFixture(), { copy: en })
    expect(html).toContain(en.editor.editTitle)
    expect(html).toContain(en.editor.sections.trigger)
    expect(html).toContain(en.models.addFallback)
    expect(html).toContain(en.placement.strict)
  })
})

describe('manual schedule feedback', () => {
  function renderManual(copy = zh, manualRun = fleetSnapshot().manualRun): string {
    return renderToStaticMarkup(
      <FleetScheduleNotice notice={{ manualName: 'Nightly' }} manualRun={manualRun} copy={copy} onClose={() => {}} />
    )
  }

  function manualRun(clientRequestId: string, overrides: Partial<ScheduleRun> = {}): ScheduleRun {
    return runFixture({
      trigger: 'manual',
      origin: { kind: 'user', surface: 'desktop', machineId: 'issuer' },
      clientRequestId,
      ...overrides
    })
  }

  it.each(['running', 'unknown'] as const)('keeps the stop request when an update adds the session without the stop marker (%s)', async status => {
    request.mockImplementationOnce(async payload => {
      if (payload.op !== 'schedule.run') throw new Error('expected a manual run')
      return { run: manualRun(payload.clientRequestId, { status: 'starting', sessionKey: null, endedAt: null }) }
    }).mockResolvedValueOnce({ schedules: [scheduleFixture()], total: 1, nextCursor: null })
    const { clientRequestId } = await runFleetScheduleNow('sch_1')
    const active = manualRun(clientRequestId, { status: 'starting', sessionKey: null, endedAt: null })
    const page = (run: ScheduleRun) => ({ runs: [run], total: 1, nextCursor: null })
    request.mockResolvedValueOnce(page(active))
    await refreshFleetHistory(active.scheduleId)
    const accepted = { ...active, stopReason: 'user' as const }
    const progress = { ...active, sessionKey: 'remote-session', status, stopReason: null }
    request.mockResolvedValueOnce({ run: accepted }).mockResolvedValueOnce(page(progress))
    await stopFleetRun(active.scheduleId, active.id)
    expect(renderManual()).toContain(zh.history.stopRequested)
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([{ ...progress, stopReason: 'user' }])
    const finished = { ...progress, status: 'succeeded' as const, endedAt: 6000 }
    request.mockResolvedValueOnce(page(finished))
    await refreshFleetHistory(active.scheduleId)
    expect(renderManual()).not.toContain(zh.history.stopRequested)
    expect(renderManual()).toContain(zh.card.runResult('Nightly', zh.history.statuses.succeeded))
    expect(fleetSnapshot().histories.sch_1.runs).toEqual([finished])
  })

  it('keeps a confirmed stop in the manual notice when the run falls behind 50 newer skips', async () => {
    request.mockImplementationOnce(async (payload) => {
      if (payload.op !== 'schedule.run') throw new Error('expected a manual run')
      return { run: manualRun(payload.clientRequestId, { status: 'running', endedAt: null }) }
    }).mockResolvedValueOnce({ schedules: [scheduleFixture({ overlap: 'skip' })], total: 1, nextCursor: null })
    const { clientRequestId } = await runFleetScheduleNow('sch_1')
    const active = manualRun(clientRequestId, { status: 'running', endedAt: null })
    const firstPage = {
      runs: Array.from({ length: 50 }, (_, index) => runFixture({
        id: 'skip-' + index, status: 'skipped', scheduledFor: active.scheduledFor + (50 - index) * 1000
      })),
      total: 51, nextCursor: 'older'
    }
    const stalePage = { runs: [active], total: 51, nextCursor: null }
    request.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(stalePage)
    await refreshFleetHistory(active.scheduleId)
    await loadMoreFleetHistory(active.scheduleId)
    expect(renderManual()).toContain(zh.history.statuses.running)
    const stopped = manualRun(clientRequestId, { status: 'stopped', stopReason: 'user', machineId: 'other-executor' })
    request.mockResolvedValueOnce({ run: stopped }).mockResolvedValueOnce(firstPage).mockResolvedValueOnce(stalePage)
    await stopFleetRun(active.scheduleId, active.id)
    expect(fleetSnapshot().histories.sch_1.runs).toEqual(firstPage.runs)
    expect(renderManual()).toContain(zh.card.runResult('Nightly', zh.history.statuses.stopped))
    await loadMoreFleetHistory(active.scheduleId)
    expect(fleetSnapshot().histories.sch_1.runs.at(-1)).toEqual(stopped)
    expect(renderManual()).not.toContain(zh.history.statuses.running)
    expect(request.mock.calls.filter(([op]) => op.op === 'schedule.stop')).toHaveLength(1)
  })

  it.each(['running', 'lost'] as const)('retains the terminal result after refreshing away an older page with a %s receipt', async (reply) => {
    request.mockImplementationOnce(async (payload) => {
      if (payload.op !== 'schedule.run' || reply === 'lost') throw new Error('timeout')
      return { run: manualRun(payload.clientRequestId, { status: 'running', endedAt: null }) }
    })
    if (reply === 'running') request.mockResolvedValueOnce({ schedules: [scheduleFixture()], total: 1, nextCursor: null })
    const manual = await runFleetScheduleNow('sch_1')
    const recent = { runs: [runFixture({ id: 'other' })], total: 2, nextCursor: 'older' }
    const finished = manualRun(manual.clientRequestId, { status: 'failed', error: 'failed on executor' })
    request.mockResolvedValueOnce(recent)
      .mockResolvedValueOnce({ runs: [finished], total: 2, nextCursor: null })
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce({ runs: [{ ...finished, status: 'running', error: null }], total: 1, nextCursor: null })
    await refreshFleetHistory('sch_1')
    expect(renderManual()).toContain(reply === 'running' ? zh.history.statuses.running : zh.card.runUnconfirmed('Nightly'))
    await loadMoreFleetHistory('sch_1')
    expect(renderManual()).toContain('failed on executor')
    await refreshFleetHistory('sch_1')
    expect(fleetSnapshot().histories.sch_1.runs).toEqual(recent.runs)
    expect(renderManual()).toContain('failed on executor')
    await refreshFleetHistory('sch_1')
    expect(renderManual()).toContain('failed on executor')
  })

  it('pins the first recovered run and issuing machine while the execution machine can change', async () => {
    request.mockRejectedValueOnce(new Error('timeout'))
    const manual = await runFleetScheduleNow('sch_1')
    const active = manualRun(manual.clientRequestId, { status: 'running', endedAt: null })
    const renderAfter = async (runs: ScheduleRun[]) => {
      request.mockResolvedValueOnce({ runs, nextCursor: null, total: runs.length })
      await refreshFleetHistory('sch_1')
      return renderManual()
    }
    const done = manualRun(manual.clientRequestId, { machineId: 'another-executor' })
    const otherIssuer = { ...done, origin: { kind: 'user', surface: 'desktop', machineId: 'other' } } as const
    expect(await renderAfter([active, { ...otherIssuer, id: 'second' }])).toContain(zh.card.runUnconfirmed('Nightly'))
    expect(await renderAfter([active])).toContain(zh.history.statuses.running)
    expect(await renderAfter([{ ...done, id: 'unrelated' }])).toContain(zh.history.statuses.running)
    expect(await renderAfter([otherIssuer])).toContain(zh.history.statuses.running)
    expect(await renderAfter([done])).toContain(zh.history.statuses.succeeded)
  })

  it.each([
    ['scheduled', { trigger: 'scheduled', clientRequestId: null }],
    ['dependency', { trigger: 'dependency' }],
    ['other plan', { scheduleId: 'sch_2' }],
    ['other request', { clientRequestId: 'another' }],
    ['no request', { clientRequestId: null }],
    ['no run id', { id: '' }],
    ['iPhone caller', { origin: { kind: 'user', surface: 'iphone' } }],
    ['agent caller', { origin: { kind: 'agent', sessionKey: 'session' } }]
  ] as const)('rejects mismatched replies to a desktop manual run (%s)', async (_kind, overrides) => {
    request.mockImplementationOnce(async (payload) => {
      if (payload.op !== 'schedule.run') throw new Error('expected a manual run')
      return { run: manualRun(payload.clientRequestId, overrides) }
    })
    const manual = await runFleetScheduleNow('sch_1')
    expect(manual.ok).toBe(false)
    const html = renderManual()
    expect(html).toContain(zh.card.runUnconfirmed('Nightly'))
    expect(html).not.toContain(zh.history.statuses.succeeded)
    expect(request.mock.calls.filter(([payload]) => payload.op === 'schedule.run')).toHaveLength(1)
  })

  function feedback(run: ScheduleRun, copy = zh): string {
    return renderManual(copy, { scheduleId: run.scheduleId, clientRequestId: 'run-1', result: { ok: true, value: run } })
  }

  it.each([zh, en])('reports an accepted stop until the manual run is terminal in $localeTag', copy => {
    for (const status of ['pending', 'starting', 'running', 'unknown'] as const) {
      const html = feedback(runFixture({ status, stopReason: 'user' }), copy)
      expect(html).toContain(copy.history.stopRequested)
      expect(html).not.toContain(copy.card.runResult('Nightly', copy.history.statuses.stopped))
    }
    expect(feedback(runFixture({ status: 'stopped', stopReason: 'user' }), copy)).not.toContain(copy.history.stopRequested)
  })

  it.each([zh, en])('reports a failed run and distinguishes an unconfirmed attempt in $localeTag', (copy) => {
    const failed = feedback(runFixture({ status: 'failed', error: 'machine_offline' }), copy)
    expect(failed).toContain('role="alert"')
    expect(failed).toContain(copy.card.runResult('Nightly', copy.history.statuses.failed))
    expect(failed).toContain('machine_offline')
    const unknown = feedback(runFixture({ status: 'unknown' }), copy)
    expect(unknown).toContain('role="alert"')
    expect(unknown).toContain(copy.card.runUnconfirmed('Nightly'))
    expect(unknown).not.toContain(copy.card.runResult('Nightly', copy.history.statuses.failed))
  })

  it.each(['zh', 'en'] as const)('shows a definite model rejection without suggesting a history refresh (%s)', async (locale) => {
    setFleetLocale(locale)
    const copy = locale === 'zh' ? zh : en
    request.mockRejectedValueOnce(new Error("Error invoking remote method 'fleet:request': Error: model_permission_unsupported"))
    const result = await runFleetScheduleNow('sch_1')
    expect(result.ok).toBe(false)
    const html = renderManual(copy)
    expect(html).toContain('role="alert"')
    expect(html).toContain(copy.errors.modelPermission)
    expect(html).not.toContain(copy.card.runUnconfirmed('Nightly'))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('resolves a lost reply only from a matching manual run and never sends another request', async () => {
    request.mockRejectedValueOnce(new Error('timeout'))
    const manual = await runFleetScheduleNow('sch_1')
    const payload = request.mock.calls[0][0]
    if (payload.op !== 'schedule.run') throw new Error('expected a manual run')
    expect(manual.ok).toBe(false)
    const match = manualRun(payload.clientRequestId)
    request.mockResolvedValueOnce({
      runs: [
        { ...match, clientRequestId: 'another' },
        { ...match, origin: { kind: 'user', surface: 'iphone' } },
        { ...match, trigger: 'scheduled' },
        { ...match, scheduleId: 'other' }
      ],
      total: 4,
      nextCursor: null
    })
    await refreshFleetHistory('sch_1')
    const html = renderManual()
    expect(html).toContain('role="alert"')
    expect(html).toContain('请先刷新运行历史，避免重复执行')
    expect(html).toContain('timeout')
    request.mockResolvedValueOnce({ runs: [match], total: 1, nextCursor: null })
    await refreshFleetHistory('sch_1')
    const resolved = renderManual()
    expect(resolved).toContain(zh.history.statuses.succeeded)
    expect(resolved).not.toContain('timeout')
    expect(request.mock.calls.map(([call]) => call.op)).toEqual(['schedule.run', 'schedule.history', 'schedule.history'])
  })

  it('uses the latest result only for the exact run when history refreshes', async () => {
    request.mockImplementationOnce(async (payload) => {
      if (payload.op !== 'schedule.run') throw new Error('expected a manual run')
      return { run: manualRun(payload.clientRequestId, { status: 'running', endedAt: null }) }
    }).mockResolvedValueOnce({ schedules: [scheduleFixture()], total: 1, nextCursor: null })
    const { clientRequestId } = await runFleetScheduleNow('sch_1')
    const another = manualRun(clientRequestId, { id: 'different', status: 'failed' })
    request.mockResolvedValueOnce({ runs: [another], total: 1, nextCursor: null })
    await refreshFleetHistory('sch_1')
    const active = renderManual()
    expect(active).toContain(zh.history.statuses.running)
    expect(active).toContain('role="status"')
    request.mockResolvedValueOnce({ runs: [another, manualRun(clientRequestId)], total: 2, nextCursor: null })
    await refreshFleetHistory('sch_1')
    const finished = renderManual()
    expect(finished).toContain(zh.history.statuses.succeeded)
    expect(finished).not.toContain(zh.history.statuses.running)
  })
})

describe('fleet schedule history', () => {
  function cardHistory(history: Parameters<typeof FleetScheduleHistory>[0]['history'], busy: Record<string, boolean> = {}): string {
    return renderToStaticMarkup(
      <FleetScheduleHistory
        schedule={scheduleFixture()}
        history={history}
        copy={zh}
        busy={busy}
        onStop={() => {}}
        onOpenSession={() => {}}
        onRetry={() => {}}
        onLoadMore={() => {}}
      />
    )
  }

  it('shows run status, trigger, machine reason, stop reason, error and session jump', () => {
    const runs = [
      runFixture(),
      runFixture({ id: 'run_failed', status: 'failed', sessionKey: null, error: '脚本失败', machineId: 'mac2', machineReason: 'preferred' }),
      runFixture({ id: 'run_stopped', status: 'stopped', stopReason: 'user', error: null, queuedFromRunId: 'run_0', endedAt: null }),
      runFixture({ id: 'run_running', status: 'running', endedAt: null, sessionKey: null, machineId: null, machineReason: null })
    ]
    const html = cardHistory({ status: 'ready', runs, cursor: 'older', total: 9, error: null, loadingMore: false })
    expect(html).toContain(zh.history.title)
    expect(html).toContain(zh.history.total(9))
    expect(html).toContain(zh.history.statuses.succeeded)
    expect(html).toContain(zh.history.statuses.failed)
    expect(html).toContain(zh.history.statuses.stopped)
    expect(html).toContain(zh.history.statuses.running)
    expect(html).toContain(zh.history.triggers.scheduled)
    expect(html).toContain(`机器：mac1 · ${zh.history.machineReasons.fallback}`)
    expect(html).toContain(`机器：mac2 · ${zh.history.machineReasons.preferred}`)
    expect(html).toContain(zh.history.machineUnknown)
    expect(html).toContain('模型：claude/sonnet (high)')
    expect(html).toContain(zh.history.error('脚本失败'))
    expect(html).toContain(`停止原因：${zh.history.stopReasons.user}`)
    expect(html).toContain(zh.history.queuedFrom('run_0'))
    expect(html).toContain(zh.history.openSession)
    expect(html).toContain(zh.history.stop)
    expect(html).toContain(zh.history.loadMore)
  })

  it('shows the stopping state for the active stop request', () => {
    const html = cardHistory(
      { status: 'ready', runs: [runFixture({ id: 'run_live', status: 'running', endedAt: null })], cursor: null, total: 1, error: null, loadingMore: false },
      { 'stop:run_live': true }
    )
    expect(html).toContain(zh.history.stopping)
    expect(html).toContain(zh.history.stopping)
    expect(html).toContain('disabled=""')
  })

  it.each(['running', 'unknown'] as const)('does not claim the run ended when a stop request is pending and the status is %s', (status) => {
    const run = runFixture({ status, stopReason: 'user', endedAt: status === 'unknown' ? 1798088400000 : null })
    const html = cardHistory({ ...emptyHistory, total: 1, runs: [run] })
    expect(html).toContain(zh.history.statuses[status])
    expect(html).not.toContain(zh.history.stopReasonText(zh.history.stopReasons.user))
    expect(html).not.toContain('结束：')
    expect(html).toContain('已请求停止')
  })

  it('shows empty, error and stale-error-with-runs history states', () => {
    const empty = cardHistory({ status: 'ready', runs: [], cursor: null, total: 0, error: null, loadingMore: false })
    expect(empty).toContain(zh.history.empty)

    const failed = cardHistory({ status: 'error', runs: [], cursor: null, total: 0, error: 'history offline', loadingMore: false })
    expect(failed).toContain(zh.history.readFailed('history offline'))
    expect(failed).toContain(zh.history.retry)

    const stale = cardHistory({ status: 'error', runs: [runFixture()], cursor: null, total: 1, error: 'history offline', loadingMore: false })
    expect(stale).toContain(zh.history.readFailed('history offline'))
    expect(stale).toContain(zh.history.statuses.succeeded)
  })

  it('expands and collapses history from the card toggle', () => {
    const base = {
      schedule: scheduleFixture(),
      copy: zh,
      busy: {},
      onToggleHistory: () => {},
      onEdit: () => {},
      onDuplicate: () => {},
      onPause: () => {},
      onResume: () => {},
      onRunNow: () => {},
      onDelete: () => {},
      onStopRun: () => {},
      onOpenSession: () => {},
      onRetryHistory: () => {},
      onLoadMoreHistory: () => {}
    }
    const collapsed = renderToStaticMarkup(<FleetScheduleCard {...base} history={emptyHistory} expanded={false} />)
    expect(collapsed).toContain(zh.card.history)
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).not.toContain(zh.history.empty)
    const expanded = renderToStaticMarkup(<FleetScheduleCard {...base} history={emptyHistory} expanded />)
    expect(expanded).toContain(zh.card.hideHistory)
    expect(expanded).toContain('aria-expanded="true"')
    expect(expanded).toContain(zh.history.empty)
  })

  it('renders paused schedules with resume instead of pause', () => {
    const schedule = scheduleFixture({ state: 'paused', nextRunAt: null })
    const html = renderToStaticMarkup(
      <FleetScheduleCard
        schedule={schedule}
        history={emptyHistory}
        copy={zh}
        expanded={false}
        busy={{}}
        onToggleHistory={() => {}}
        onEdit={() => {}}
        onDuplicate={() => {}}
        onPause={() => {}}
        onResume={() => {}}
        onRunNow={() => {}}
        onDelete={() => {}}
        onStopRun={() => {}}
        onOpenSession={() => {}}
        onRetryHistory={() => {}}
        onLoadMoreHistory={() => {}}
      />
    )
    expect(html).toContain(zh.card.resume)
    expect(html).not.toContain(`>${zh.card.pause}</span>`)
    expect(html).toContain(zh.card.nextRunNone)
    expect(html).toContain(zh.states.paused)
  })
})

describe('fleet notification center', () => {
  it('lists read and unread notifications with read actions and destinations', async () => {
    const unread = notificationFixture()
    const read = notificationFixture({ id: 'n2', title: '已处理通知', severity: 'success', readAt: Date.UTC(2026, 11, 24, 3, 0), scheduleId: null, sessionKey: null, body: '' })
    request.mockResolvedValueOnce({ notifications: [unread, read], nextCursor: 'c1', total: 3, unread: 2 })
    await refreshFleetNotifications()
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain(zh.notifications.title)
    expect(html).toContain(zh.notifications.unreadCount(2))
    expect(html).toContain(zh.notifications.markAllRead)
    expect(html).toContain(zh.notifications.filters.all)
    expect(html).toContain(zh.notifications.filters.unread)
    expect(html).toContain('夜间检查失败')
    expect(html).toContain('目标机器离线')
    expect(html).toContain(zh.notifications.severity.failure)
    expect(html).toContain(zh.notifications.kind.schedule_run)
    expect(html).toContain(zh.notifications.readStateUnread)
    expect(html).toContain(zh.notifications.readStateRead)
    expect(html).toContain('桌面通知 / 通知中心')
    expect(html).toContain(zh.notifications.openSchedule)
    expect(html).toContain(zh.notifications.openSession)
    expect(html).toContain(zh.notifications.loadMore)
    const unreadSegment = html.slice(html.indexOf('夜间检查失败'), html.indexOf('已处理通知'))
    const readSegment = html.slice(html.indexOf('已处理通知'))
    expect(unreadSegment).toContain(zh.notifications.markRead)
    expect(readSegment).not.toContain(`>${zh.notifications.markRead}<`)
    expect(readSegment).not.toContain(zh.notifications.openSchedule)
    expect(readSegment).not.toContain(zh.notifications.openSession)
  })

  it('shows the unread-only empty state', async () => {
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 0 })
    await refreshFleetNotifications()
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 2, unread: 0 })
    setFleetNotificationsUnreadOnly(true)
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(fleetSnapshot().notifications.unreadOnly).toBe(true)
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain(zh.notifications.emptyUnreadTitle)
  })

  it('renders an error state with the reason and retry', async () => {
    request.mockRejectedValueOnce(new Error('notifications offline'))
    await refreshFleetNotifications()
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain(zh.notifications.readFailedTitle)
    expect(html).toContain(zh.notifications.readFailedDetail('notifications offline'))
    expect(html).toContain(zh.common.retry)
  })

  it('disables mark-all while it is running and announces the busy label', async () => {
    request.mockResolvedValueOnce({ notifications: [notificationFixture()], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    let resolvePending!: (value: unknown) => void
    request.mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve }))
    const pending = markAllFleetNotificationsRead()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain(zh.notifications.markingAllRead)
    expect(html).toContain('aria-busy="true"')
    resolvePending({ notifications: [], nextCursor: null, total: 0, unread: 0 })
    await pending
  })

  it('keeps notifications visible with a retry when loading more fails', async () => {
    request
      .mockResolvedValueOnce({ notifications: [notificationFixture()], nextCursor: 'c1', total: 2, unread: 1 })
      .mockRejectedValueOnce(new Error('notification page offline'))
    await refreshFleetNotifications()
    const result = await loadMoreFleetNotifications()
    expect(result).toEqual({ ok: false, error: 'notification page offline' })
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain('夜间检查失败')
    expect(html).toContain(zh.notifications.readFailedDetail('notification page offline'))
    expect(html).toContain(zh.common.retry)
  })

  it('renders the notification center in English', async () => {
    request.mockResolvedValueOnce({ notifications: [notificationFixture()], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    setFleetLocale('en')
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={en} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).toContain(en.notifications.title)
    expect(html).toContain(en.notifications.markAllRead)
    expect(html).toContain(en.notifications.unreadCount(1))
  })

  it('hides the unread count while a post-read recount is unconfirmed and shows a confirmed zero', async () => {
    const unread = notificationFixture()
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockResolvedValueOnce({ notifications: [{ ...unread, readAt: 20_000 }] })
      .mockRejectedValueOnce(new Error('recount offline'))
    await refreshFleetNotifications()
    await markFleetNotificationRead('n1')
    expect(fleetSnapshot().notifications.unread).toBeNull()
    const unknown = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(unknown).not.toContain(zh.notifications.unreadCount(0))
    expect(unknown).not.toContain(zh.notifications.unreadCount(1))

    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 0 })
    await refreshFleetNotifications()
    const confirmed = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(confirmed).toContain(zh.notifications.unreadCount(0))
  })

  it('hides the unread count while a mark-all recount is unconfirmed', async () => {
    const unread = notificationFixture()
    request.mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
    await refreshFleetNotifications()
    request
      .mockResolvedValueOnce({ notifications: [unread], nextCursor: null, total: 1, unread: 1 })
      .mockResolvedValueOnce({ notifications: [{ ...unread, readAt: 1 }] })
      .mockRejectedValueOnce(new Error('list offline'))
      .mockRejectedValueOnce(new Error('badge offline'))
    await markAllFleetNotificationsRead()
    expect(fleetSnapshot().notifications.unread).toBeNull()
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).not.toContain(zh.notifications.unreadCount(0))
    expect(html).not.toContain(zh.notifications.unreadCount(1))
  })

  it('hides the old unread count after a partially confirmed mark-all fails its recount', async () => {
    const batch = Array.from({ length: 100 }, (_, index) => notificationFixture({ id: `n${index}` }))
    const tail = notificationFixture({ id: 'n100' })
    request.mockResolvedValueOnce({
      notifications: [batch[0]],
      nextCursor: null,
      total: 101,
      unread: 101
    })
    await refreshFleetNotifications()
    request
      .mockResolvedValueOnce({ notifications: batch, nextCursor: 'page2', total: 101, unread: 101 })
      .mockResolvedValueOnce({ notifications: [tail], nextCursor: null, total: 101, unread: 101 })
      .mockResolvedValueOnce({ notifications: batch.map((item) => ({ ...item, readAt: 1 })) })
      .mockRejectedValueOnce(new Error('second batch offline'))
      .mockRejectedValueOnce(new Error('recount list offline'))
      .mockRejectedValueOnce(new Error('recount badge offline'))
    const result = await markAllFleetNotificationsRead()
    expect(result).toEqual({ ok: false, error: 'second batch offline' })
    expect(fleetSnapshot().notifications.unread).toBeNull()
    expect(fleetSnapshot().unreadBadge).toBeNull()
    const html = renderToStaticMarkup(
      <FleetNotificationCenter copy={zh} onOpenSchedule={() => {}} onOpenSession={() => {}} />
    )
    expect(html).not.toContain(zh.notifications.unreadCount(101))
    expect(html).not.toContain(zh.notifications.unreadCount(0))
    expect(html).not.toContain(zh.notifications.unreadCount(1))
  })
})

describe('fleet scheduled sessions panel', () => {
  it('lists scheduled sessions separately with machine, provider and open action', async () => {
    request.mockResolvedValueOnce({
      sessions: [sessionRowFixture(), sessionRowFixture({ sessionKey: 'native:def', title: '第二个会话', pendingQuestions: 2 })],
      nextCursor: 'c1',
      total: 3
    })
    await refreshFleetSessions()
    const html = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(html).toContain(zh.sessions.title)
    expect(html).toContain(zh.sessions.hint)
    expect(html).toContain(zh.sessions.count(3, 2))
    expect(html).toContain('夜间检查会话')
    expect(html).toContain('第二个会话')
    expect(html).toContain('机器：mac1')
    expect(html).toContain('Provider：claude')
    expect(html).toContain('目录：/srv/scry')
    expect(html).toContain(zh.sessions.pendingQuestions(2))
    expect(html).toContain(zh.sessions.outcome('completed'))
    expect(html).toContain(zh.sessions.open)
    expect(html).toContain(zh.sessions.loadMore)
  })

  it('keeps sessions visible with a retry when loading more fails', async () => {
    request
      .mockResolvedValueOnce({ sessions: [sessionRowFixture()], nextCursor: 'c1', total: 2 })
      .mockRejectedValueOnce(new Error('session page offline'))
    await refreshFleetSessions()
    const result = await loadMoreFleetSessions()
    expect(result).toEqual({ ok: false, error: 'session page offline' })
    const html = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(html).toContain('夜间检查会话')
    expect(html).toContain(zh.sessions.readFailedDetail('session page offline'))
    expect(html).toContain(zh.common.retry)
  })

  it('shows empty and failed states distinctly', async () => {
    request.mockResolvedValueOnce({ sessions: [], nextCursor: null, total: 0 })
    await refreshFleetSessions()
    const empty = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(empty).toContain(zh.sessions.empty)

    request.mockRejectedValueOnce(new Error('sessions offline'))
    await refreshFleetSessions()
    const failed = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(failed).toContain(zh.sessions.readFailedTitle)
    expect(failed).toContain(zh.sessions.readFailedDetail('sessions offline'))
    expect(failed).toContain(zh.common.retry)
  })

  it('renders session content, truncation and older paging controls', async () => {
    const page: FleetSessionReadPage = {
      session: {
        sessionKey: 'native:abc',
        title: '夜间检查会话',
        provider: 'claude',
        profile: null,
        cwd: '/srv/scry',
        activeRunId: 'run_live',
        status: 'running',
        machineId: 'mac1'
      },
      items: [
        {
          itemId: 'native:abc:1',
          seq: 1,
          ordinal: 1,
          author: 'user',
          origin: 'local',
          delivery: 'recorded',
          outcome: null,
          text: '开始检查',
          textTruncated: false,
          nextTextOffset: null
        },
        {
          itemId: 'native:abc:2',
          seq: 2,
          ordinal: 2,
          author: 'agent',
          origin: 'remote',
          delivery: 'streamed',
          outcome: 'settled',
          text: '已完成检查，发现 2 个风险',
          textTruncated: true,
          nextTextOffset: 4000
        }
      ],
      nextSeq: null,
      hasMore: true
    }
    request.mockResolvedValueOnce(page)
    await openFleetSession('native:abc', 'mac1')
    const html = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(html).toContain(zh.sessions.detail.back)
    expect(html).toContain('夜间检查会话')
    expect(html).toContain(zh.sessions.detail.status('running'))
    expect(html).toContain('机器：mac1')
    expect(html).toContain(zh.sessions.activeRun('run_live'))
    expect(html).toContain(zh.sessions.detail.itemLabel(1, zh.sessions.detail.authors.user))
    expect(html).toContain(zh.sessions.detail.itemLabel(2, zh.sessions.detail.authors.agent))
    expect(html).toContain('开始检查')
    expect(html).toContain('已完成检查，发现 2 个风险')
    expect(html).toContain(zh.sessions.detail.delivery('streamed'))
    expect(html).toContain(zh.sessions.detail.outcome('settled'))
    expect(html).toContain(zh.sessions.detail.origins.remote)
    expect(html).toContain(zh.sessions.detail.truncated)
    expect(html).toContain(zh.sessions.detail.loadOlder)
  })

  it('renders session detail errors and an empty turn list', async () => {
    request.mockRejectedValueOnce(new Error('session gone'))
    await openFleetSession('native:missing', null)
    const failed = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(failed).toContain(zh.sessions.readFailedTitle)
    expect(failed).toContain(zh.sessions.detail.readFailed('session gone'))
    expect(failed).toContain(zh.common.retry)

    request.mockResolvedValueOnce({
      session: {
        sessionKey: 'native:empty',
        title: null,
        provider: null,
        profile: null,
        cwd: null,
        activeRunId: null,
        status: 'idle',
        machineId: null
      },
      items: [],
      nextSeq: null,
      hasMore: false
    })
    await openFleetSession('native:empty', null)
    const empty = renderToStaticMarkup(<FleetSessionsPanel copy={zh} />)
    expect(empty).toContain(zh.sessions.untitled)
    expect(empty).toContain(zh.sessions.detail.empty)
  })
})

describe('fleet sidebar navigation', () => {
  const sidebar = (extra: Record<string, unknown> = {}): string => renderToStaticMarkup(
    <Sidebar
      projects={[]}
      activeCwd={null}
      onNewChat={() => {}}
      onPick={() => {}}
      onTogglePin={() => {}}
      onArchive={() => {}}
      onFleet={() => {}}
      fleetActive
      onOpenFleetSession={() => {}}
      onOpenAllFleetSessions={() => {}}
      {...extra}
    />
  )

  it('puts the schedules entry in the workbench drawer with active state and unread badge', async () => {
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 3 })
    await refreshFleetUnreadBadge()
    const html = sidebar()
    expect(html).toContain('class="sb-workbench-drawer" data-open="true"')
    expect(html).toContain('class="sb-navitem active" data-nav="fleet"')
    expect(html).not.toContain('sb-fleet-entry')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain(zh.nav.label)
    expect(html).toContain(`aria-label="${zh.nav.unread(3)}"`)
    expect(html).toContain('>3<')
  })

  it('caps the unread badge and hides it at zero', async () => {
    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 120 })
    await refreshFleetUnreadBadge()
    const big = sidebar()
    expect(big).toContain(zh.nav.badgeCap)
    expect(big).toContain(`aria-label="${zh.nav.unread(120)}"`)

    request.mockResolvedValueOnce({ notifications: [], nextCursor: null, total: 0, unread: 0 })
    await refreshFleetUnreadBadge()
    const none = sidebar()
    expect(none).not.toContain('sb-nav-badge')
  })

  it('renders scheduled sessions in a dedicated sidebar group, never inside project groups', async () => {
    request.mockResolvedValueOnce({
      sessions: [sessionRowFixture(), sessionRowFixture({ sessionKey: 'native:def', title: '第二个定时会话', machineId: 'mac2' })],
      nextCursor: null,
      total: 2
    })
    await refreshFleetSessions()
    const html = sidebar()
    expect(html).toContain('class="sb-fleet-sessions"')
    expect(html).toContain(`aria-label="${zh.sessions.groupLabel}"`)
    expect(html).toContain(zh.sessions.title)
    expect(html).toContain(zh.sessions.viewAll)
    expect(html).toContain('夜间检查会话')
    expect(html).toContain('第二个定时会话')
    expect(html).toContain('机器：mac2')
    expect(html).toContain(`aria-expanded="true"`)
    expect(html).not.toContain('sb-proj-row')
  })

  it('hides the scheduled sessions group when there are none and uses the stored language', async () => {
    request.mockResolvedValueOnce({ sessions: [], nextCursor: null, total: 0 })
    await refreshFleetSessions()
    expect(sidebar()).not.toContain('sb-fleet-sessions')

    setFleetLocale('en')
    const html = sidebar()
    expect(html).toContain('class="sb-navitem active" data-nav="fleet"')
    expect(html).toContain(en.nav.label)
  })
})
