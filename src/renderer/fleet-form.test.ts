import { describe, expect, it } from 'vitest'
import type { Schedule, ScheduleDraft } from '@shared/fleet'
import { pickFleetCopy } from './constants/fleet-copy'
import {
  changedSchedulePatch,
  defaultFleetForm,
  describeModelsValue,
  describeNotificationValue,
  describePlacementValue,
  describeTrigger,
  describeWorkspaceValue,
  draftFromFleetForm,
  duplicateScheduleDraft,
  fleetFormFromSchedule,
  formatDateTime,
  formatTriggerMoment,
  parseLocalDateTime,
  pathMachineKey,
  pathPathKey,
  preferredModelKey,
  validateTriggerForm,
  fallbackModelKey,
  type FleetForm
} from './fleet-form'
import { previewFleetTrigger } from './fleet-clock-adapter'

const zh = pickFleetCopy('zh')
const en = pickFleetCopy('en')

const local = (year: number, month: number, day: number, hour: number, minute: number): number =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime()

function baseForm(overrides: Partial<FleetForm> = {}): FleetForm {
  const form = defaultFleetForm(local(2026, 12, 24, 10, 0), 'Asia/Shanghai')
  return {
    ...form,
    name: '夜间检查',
    prompt: '检查仓库状态',
    repository: 'github.com/acme/scry',
    preferred: { provider: 'claude', model: 'sonnet', effort: '' },
    ...overrides
  }
}

function scheduleFixture(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch_1',
    name: 'Nightly',
    prompt: 'Review the repository',
    state: 'active',
    revision: 3,
    strict: false,
    trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
    placement: { mode: 'auto' },
    models: { preferred: { provider: 'claude', model: 'sonnet' }, fallbacks: [] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: [],
    origin: { kind: 'user', surface: 'desktop' },
    createdAt: 1_000,
    updatedAt: 2_000,
    nextRunAt: null,
    ...overrides
  }
}

function draftFor(form: FleetForm): ScheduleDraft {
  const result = draftFromFleetForm(form, zh, local(2026, 12, 24, 10, 0))
  expect(result.errors).toEqual({})
  if (!result.draft) throw new Error('draft missing')
  return result.draft
}

describe('fleet trigger rules', () => {
  it('checks once at submission time and preserves an unchanged schedule when only its name changes', () => {
    const at = local(2026, 12, 25, 9, 30)
    const form = baseForm({ trigger: { ...baseForm().trigger, kind: 'once', onceAt: '2026-12-25T09:30' } })
    expect(draftFromFleetForm(form, zh, at - 1).draft?.trigger).toEqual({ kind: 'once', at })
    for (const now of [at, at + 1]) {
      expect(draftFromFleetForm(form, zh, now)).toMatchObject({ draft: null, errors: { onceAt: '请选择未来的运行时间。' } })
    }
    const existing = scheduleFixture({ state: 'paused', trigger: { kind: 'once', at } })
    const editing = fleetFormFromSchedule(existing)
    editing.name = 'Renamed'
    const draft = draftFromFleetForm(editing, zh, at + 1).draft
    expect(draft && changedSchedulePatch(existing, draft)).toEqual({ name: 'Renamed' })
    editing.trigger.onceAt = '2026-12-25T09:29'
    expect(draftFromFleetForm(editing, en, at + 1).draft).toBeNull()
    const copied = fleetFormFromSchedule(duplicateScheduleDraft(existing, zh))
    expect(draftFromFleetForm(copied, zh, at + 1).draft).toBeNull()
    copied.trigger.onceAt = '2026-12-25T09:31'
    expect(draftFromFleetForm(copied, zh, at + 1).draft).toMatchObject({ name: 'Nightly 副本', prompt: existing.prompt })
  })

  it('compiles once, interval, daily, weekly, monthly and cron presets', () => {
    expect(draftFor(baseForm({ trigger: { ...baseForm().trigger, kind: 'once', onceAt: '2026-12-25T09:30' } })).trigger)
      .toEqual({ kind: 'once', at: local(2026, 12, 25, 9, 30) })
    expect(
      draftFor(baseForm({
        trigger: { ...baseForm().trigger, kind: 'interval', intervalValue: '2', intervalUnit: 'hours', intervalAnchor: '2026-12-25T08:00' }
      })).trigger
    ).toEqual({ kind: 'interval', everyMs: 7_200_000, anchorAt: local(2026, 12, 25, 8, 0) })
    expect(
      draftFor(baseForm({ trigger: { ...baseForm().trigger, kind: 'daily', time: '09:05', timezone: ' Asia/Shanghai ' } })).trigger
    ).toEqual({ kind: 'cron', expression: '5 9 * * *', timezone: 'Asia/Shanghai' })
    expect(
      draftFor(baseForm({ trigger: { ...baseForm().trigger, kind: 'weekly', weekday: '1', time: '08:30', timezone: 'UTC' } })).trigger
    ).toEqual({ kind: 'cron', expression: '30 8 * * 1', timezone: 'UTC' })
    expect(
      draftFor(baseForm({ trigger: { ...baseForm().trigger, kind: 'monthly', monthDay: '15', time: '07:00', timezone: 'UTC' } })).trigger
    ).toEqual({ kind: 'cron', expression: '0 7 15 * *', timezone: 'UTC' })
    expect(
      draftFor(baseForm({ trigger: { ...baseForm().trigger, kind: 'cron', expression: ' */15 * * * * ', timezone: 'UTC' } })).trigger
    ).toEqual({ kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' })
  })

  it('reports field-level errors for invalid trigger input', () => {
    const once = validateTriggerForm({ ...baseForm().trigger, kind: 'once', onceAt: '' }, zh)
    expect(once.trigger).toBeNull()
    expect(once.errors.onceAt).toBe(zh.validation.required(zh.trigger.onceAt))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'once', onceAt: '2026-02-30T09:00' }, zh).errors.onceAt)
      .toBe(zh.validation.invalid(zh.trigger.onceAt))

    const interval = validateTriggerForm({ ...baseForm().trigger, kind: 'interval', intervalValue: '0.01', intervalUnit: 'minutes' }, zh)
    expect(interval.trigger).toBeNull()
    expect(interval.errors.intervalValue).toBe(zh.validation.minInterval(1))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'interval', intervalValue: 'abc' }, zh).errors.intervalValue)
      .toBe(zh.validation.invalidNumber(zh.trigger.intervalEvery))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'interval', intervalAnchor: '' }, zh).errors.intervalAnchor)
      .toBe(zh.validation.required(zh.trigger.intervalAnchor))

    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'daily', time: '25:00' }, zh).errors.time)
      .toBe(zh.validation.invalid(zh.trigger.dailyTime))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'monthly', monthDay: '32' }, zh).errors.monthDay)
      .toBe(zh.validation.outOfRange(zh.trigger.monthlyDay, 1, 31))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'cron', expression: '0 9 * *' }, zh).errors.expression)
      .toBe(zh.validation.cronFields)
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'cron', expression: '0 9 * * MON' }, zh).errors.expression)
      .toBeUndefined()
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'cron', expression: '0 9 * jan-mar MON-FRI' }, zh).errors.expression)
      .toBeUndefined()
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'cron', expression: '0 9 ? * *' }, zh).errors.expression)
      .toBe(zh.validation.cronChars)
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'cron', expression: '0 0 9 * * *' }, zh).errors.expression)
      .toBe(zh.validation.cronFields)
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'daily', timezone: 'Mars/Base' }, zh).errors.timezone)
      .toBe(zh.validation.unknownTimezone('Mars/Base'))
    expect(validateTriggerForm({ ...baseForm().trigger, kind: 'daily', timezone: '' }, zh).errors.timezone)
      .toBe(zh.validation.required(zh.trigger.timezone))
  })

  it('previews with the shared clock and reports 6-field cron as not previewable', () => {
    const preview = previewFleetTrigger(
      { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      Date.UTC(2026, 11, 24, 0, 0),
      3
    )
    expect(preview).toEqual({
      status: 'ok',
      occurrences: [
        Date.UTC(2026, 11, 24, 1, 0),
        Date.UTC(2026, 11, 25, 1, 0),
        Date.UTC(2026, 11, 26, 1, 0)
      ]
    })
    expect(previewFleetTrigger({ kind: 'once', at: 5_000 }, 1_000, 2)).toEqual({ status: 'ok', occurrences: [5_000] })
    expect(previewFleetTrigger({ kind: 'once', at: 1_000 }, 1_000, 2)).toEqual({ status: 'ok', occurrences: [] })
    expect(previewFleetTrigger({ kind: 'cron', expression: '0 0 9 * * *', timezone: 'UTC' }, 0, 2)).toEqual({ status: 'failed' })
  })

  it('describes triggers in Chinese and English', () => {
    const daily = { kind: 'cron' as const, expression: '0 9 * * *', timezone: 'Asia/Shanghai' }
    expect(describeTrigger(daily, zh)).toBe('每天 09:00（Asia/Shanghai）')
    expect(describeTrigger(daily, en)).toBe('Daily at 09:00 (Asia/Shanghai)')
    const weekly = { kind: 'cron' as const, expression: '30 8 * * 1', timezone: 'UTC' }
    expect(describeTrigger(weekly, zh)).toBe('每周周一 08:30（UTC）')
    expect(describeTrigger(weekly, en)).toBe('Every Monday at 08:30 (UTC)')
    const monthly = { kind: 'cron' as const, expression: '0 7 15 * *', timezone: 'UTC' }
    expect(describeTrigger(monthly, zh)).toBe('每月 15 日 07:00（UTC）')
    expect(describeTrigger(monthly, en)).toBe('Monthly on day 15 at 07:00 (UTC)')
    const generic = { kind: 'cron' as const, expression: '*/15 * * * *', timezone: 'UTC' }
    expect(describeTrigger(generic, zh)).toBe('Cron */15 * * * *（UTC）')
    expect(describeTrigger(generic, en)).toBe('Cron */15 * * * * (UTC)')
    const at = local(2026, 12, 25, 9, 0)
    expect(describeTrigger({ kind: 'once', at }, zh)).toBe(`单次 · ${formatDateTime(at, zh)}`)
    expect(describeTrigger({ kind: 'once', at }, en)).toBe(`Once · ${formatDateTime(at, en)}`)
    expect(describeTrigger({ kind: 'interval', everyMs: 7_200_000, anchorAt: at }, en))
      .toBe(`Every 2 hours · starting ${formatDateTime(at, en)}`)
    expect(describeTrigger({ kind: 'interval', everyMs: 90_000, anchorAt: at }, en))
      .toBe(`Every 90 seconds · starting ${formatDateTime(at, en)}`)
    expect(formatTriggerMoment(Date.UTC(2026, 11, 24, 1, 0), daily, zh)).toContain('09:00')
  })
})

describe('fleet draft from form', () => {
  it('builds a complete draft and trims free-text fields', () => {
    const form = baseForm({
      name: '  夜间检查  ',
      branch: '  main  ',
      paths: [{ machineId: 'mac1', path: '/srv/scry' }],
      placementMode: 'prefer',
      machineIds: ['mac1'],
      machineDraft: 'mac2',
      strict: true,
      preferred: { provider: 'codex', model: ' gpt-5 ', effort: ' high ' },
      fallbacks: [{ provider: 'claude', model: 'sonnet', effort: '' }],
      dependsOn: ['sch_0'],
      overlap: 'queue_once',
      notificationPolicy: 'always',
      notificationChannels: ['desktop', 'center']
    })
    expect(draftFor(form)).toEqual({
      name: '夜间检查',
      prompt: '检查仓库状态',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      workspace: {
        kind: 'git_repo',
        repository: 'github.com/acme/scry',
        branch: 'main',
        paths: { mac1: '/srv/scry' }
      },
      placement: { mode: 'prefer', machineIds: ['mac1', 'mac2'] },
      strict: true,
      models: {
        preferred: { provider: 'codex', model: 'gpt-5', effort: 'high' },
        fallbacks: [{ provider: 'claude', model: 'sonnet' }]
      },
      notification: { policy: 'always', channels: ['desktop', 'center'] },
      overlap: 'queue_once',
      dependsOn: ['sch_0']
    })
  })

  it('validates basics, prompt size, workspace, paths and branch', () => {
    const errors = draftFromFleetForm(baseForm({ name: ' ', prompt: '', repository: '' }), zh).errors
    expect(errors.name).toBe(zh.validation.required(zh.editor.name))
    expect(errors.prompt).toBe(zh.validation.required(zh.editor.prompt))
    expect(errors.repository).toBe(zh.validation.required(zh.workspace.repository))

    const tooBig = baseForm({ prompt: 'x'.repeat(64 * 1024 + 1) })
    expect(draftFromFleetForm(tooBig, zh).errors.prompt).toBe(zh.validation.bytesExceeded(64 * 1024))

    const machinePathsEmpty = draftFromFleetForm(baseForm({ workspaceKind: 'machine_paths', paths: [] }), zh).errors
    expect(machinePathsEmpty.paths).toBe(zh.validation.pathMappingsRequired)

    const partialPaths = draftFromFleetForm(
      baseForm({ paths: [{ machineId: 'mac1', path: '' }, { machineId: '', path: '/repo' }] }),
      zh
    ).errors
    expect(partialPaths[pathPathKey(0)]).toBe(zh.validation.required(zh.workspace.path))
    expect(partialPaths[pathMachineKey(1)]).toBe(zh.validation.required(zh.workspace.machine))

    const duplicate = draftFromFleetForm(
      baseForm({ paths: [{ machineId: 'mac1', path: '/a' }, { machineId: 'mac1', path: '/b' }] }),
      zh
    ).errors
    expect(duplicate.paths).toBe(zh.validation.duplicates(zh.workspace.machine))

    const branch = draftFromFleetForm(baseForm({ branch: 'b'.repeat(241) }), zh).errors
    expect(branch.branch).toBe(zh.validation.tooLong(zh.workspace.branch, 240))
  })

  it('validates placement, models, dependencies and notification policy', () => {
    expect(draftFromFleetForm(baseForm({ placementMode: 'fixed', machineIds: [], machineDraft: '  ' }), zh).errors.placement)
      .toBe(zh.validation.machineMissing)
    expect(draftFor(baseForm({ placementMode: 'fixed', machineIds: [], machineDraft: 'mac3' })).placement)
      .toEqual({ mode: 'fixed', machineIds: ['mac3'] })

    const missingModel = draftFromFleetForm(baseForm({ preferred: { provider: 'claude', model: '', effort: '' } }), zh).errors
    expect(missingModel[preferredModelKey('model')]).toBe(zh.validation.required(`${zh.models.preferred} ${zh.models.model}`))

    const missingFallback = draftFromFleetForm(
      baseForm({ fallbacks: [{ provider: 'codex', model: ' ', effort: '' }] }),
      zh
    ).errors
    expect(missingFallback[fallbackModelKey(0, 'model')]).toBe(
      zh.validation.required(`${zh.models.fallback(0)} ${zh.models.model}`)
    )

    const tooManyDeps = draftFromFleetForm(
      baseForm({ dependsOn: Array.from({ length: 33 }, (_, index) => `sch_${index}`) }),
      zh
    ).errors
    expect(tooManyDeps.dependsOn).toBe(zh.validation.tooMany(zh.dependencies.label, 32))

    expect(
      draftFromFleetForm(baseForm({ notificationPolicy: 'never', notificationChannels: ['center'] }), zh).errors.notification
    ).toBe(zh.validation.notificationChannelsForbidden)
    expect(
      draftFromFleetForm(baseForm({ notificationPolicy: 'always', notificationChannels: [] }), zh).errors.notification
    ).toBe(zh.validation.notificationChannels)
    expect(draftFor(baseForm({ notificationPolicy: 'never', notificationChannels: [] })).notification)
      .toEqual({ policy: 'never', channels: [] })
  })

  it('round-trips every schedule trigger and workspace shape through the editor form', () => {
    const schedules: Schedule[] = [
      scheduleFixture({ trigger: { kind: 'once', at: local(2026, 12, 25, 9, 30) } }),
      scheduleFixture({ trigger: { kind: 'interval', everyMs: 7_200_000, anchorAt: local(2026, 12, 25, 8, 0) } }),
      scheduleFixture({ trigger: { kind: 'cron', expression: '5 9 * * *', timezone: 'Europe/Berlin' } }),
      scheduleFixture({ trigger: { kind: 'cron', expression: '30 8 * * 1', timezone: 'UTC' } }),
      scheduleFixture({ trigger: { kind: 'cron', expression: '0 7 15 * *', timezone: 'UTC' } }),
      scheduleFixture({ trigger: { kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' } }),
      scheduleFixture({
        workspace: { kind: 'machine_paths', paths: { mac1: '/srv/scry' }, branch: 'main' },
        placement: { mode: 'fixed', machineIds: ['mac1', 'mac2'] },
        models: {
          preferred: { provider: 'codex', model: 'gpt-5', effort: 'low' },
          fallbacks: [{ provider: 'claude', model: 'sonnet' }]
        },
        notification: { policy: 'never', channels: [] },
        overlap: 'queue_once',
        strict: true,
        dependsOn: ['sch_0']
      })
    ]
    for (const schedule of schedules) {
      const form = fleetFormFromSchedule(schedule, 'Asia/Shanghai')
      expect(draftFor(form)).toEqual({
        name: schedule.name,
        prompt: schedule.prompt,
        trigger: schedule.trigger,
        workspace: schedule.workspace,
        placement: schedule.placement,
        strict: schedule.strict,
        models: schedule.models,
        notification: schedule.notification,
        overlap: schedule.overlap,
        dependsOn: schedule.dependsOn
      })
    }
    const kinds = schedules.map((schedule) => fleetFormFromSchedule(schedule, 'Asia/Shanghai').trigger.kind)
    expect(kinds).toEqual(['once', 'interval', 'daily', 'weekly', 'monthly', 'cron', 'daily'])
  })

  it('keeps sub-minute intervals and second-precision anchors when editing another field', () => {
    const anchor = local(2026, 12, 25, 8, 0) + 42_123
    const schedule = scheduleFixture({
      trigger: { kind: 'interval', everyMs: 1_500, anchorAt: anchor }
    })
    const form = fleetFormFromSchedule(schedule, 'Asia/Shanghai')
    expect(draftFor(form).trigger).toEqual({ kind: 'interval', everyMs: 1_500, anchorAt: anchor })
    form.name = 'Renamed'
    const draft = draftFor(form)
    expect(draft.trigger).toEqual({ kind: 'interval', everyMs: 1_500, anchorAt: anchor })
    expect(changedSchedulePatch(schedule, draft)).toEqual({ name: 'Renamed' })

    const onceAnchor = local(2026, 12, 25, 9, 30) + 5_678
    const once = scheduleFixture({ trigger: { kind: 'once', at: onceAnchor } })
    const onceForm = fleetFormFromSchedule(once, 'Asia/Shanghai')
    onceForm.name = 'Renamed once'
    expect(draftFor(onceForm).trigger).toEqual({ kind: 'once', at: onceAnchor })
  })

  it('computes minimal update patches and ignores record key order', () => {
    const schedule = scheduleFixture({
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', paths: { mac1: '/a', mac2: '/b' } }
    })
    const unchanged: ScheduleDraft = {
      name: schedule.name,
      prompt: schedule.prompt,
      trigger: schedule.trigger,
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry', paths: { mac2: '/b', mac1: '/a' } },
      placement: schedule.placement,
      strict: schedule.strict,
      models: schedule.models,
      notification: schedule.notification,
      overlap: schedule.overlap,
      dependsOn: schedule.dependsOn
    }
    expect(changedSchedulePatch(schedule, unchanged)).toBeNull()
    const changed = changedSchedulePatch(schedule, { ...unchanged, name: 'Renamed', overlap: 'queue_once' })
    expect(changed).toEqual({ name: 'Renamed', overlap: 'queue_once' })
  })

  it('creates localized duplicate names within the name limit', () => {
    expect(duplicateScheduleDraft(scheduleFixture(), zh).name).toBe('Nightly 副本')
    expect(duplicateScheduleDraft(scheduleFixture(), en).name).toBe('Nightly (copy)')
    const long = duplicateScheduleDraft(scheduleFixture({ name: 'n'.repeat(200) }), en)
    expect(long.name.length).toBe(200)
    expect(long.name.endsWith(' (copy)')).toBe(true)
  })

  it('summarizes workspace, placement, models and notifications', () => {
    expect(describeWorkspaceValue({ kind: 'git_repo', repository: 'github.com/acme/scry', branch: 'main' }))
      .toBe('github.com/acme/scry @ main')
    expect(describeWorkspaceValue({ kind: 'machine_paths', paths: { mac1: '/srv/a', mac2: '/srv/b' } })).toBe('/srv/a, /srv/b')
    expect(describePlacementValue({ mode: 'auto' }, zh)).toBe('自动')
    expect(describePlacementValue({ mode: 'prefer', machineIds: ['mac1', 'mac2'] }, en)).toBe('Prefer · mac1, mac2')
    expect(describeModelsValue({ preferred: { provider: 'claude', model: 'sonnet' }, fallbacks: [{ provider: 'codex', model: 'gpt-5' }] }))
      .toBe('claude/sonnet +1')
    expect(describeNotificationValue({ policy: 'failure', channels: ['desktop', 'center'] }, en))
      .toBe('On failure · Desktop / Notification center')
    expect(describeNotificationValue({ policy: 'never', channels: [] }, zh)).toBe('从不')
  })

  it('parses datetime-local values strictly and rejects rolled-over dates', () => {
    expect(parseLocalDateTime('2026-12-24T09:05')).toBe(local(2026, 12, 24, 9, 5))
    expect(parseLocalDateTime('2026-02-30T09:05')).toBeNull()
    expect(parseLocalDateTime('not-a-date')).toBeNull()
  })
})
