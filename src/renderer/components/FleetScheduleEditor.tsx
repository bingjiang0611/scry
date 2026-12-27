import { useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { FLEET_MAX_MODEL_FALLBACKS, FLEET_MAX_PATH_MAPPINGS, FLEET_MAX_PROMPT_BYTES, FLEET_PROVIDER_IDS } from '@shared/fleet'
import type {
  FleetNotificationChannel,
  FleetNotificationPolicy,
  MachineSummary,
  Schedule,
  ScheduleDraft,
  ScheduleOverlapPolicy
} from '@shared/fleet'
import type { ProviderId } from '@shared/provider'
import type { FleetCopy, FleetIntervalUnit } from '../constants/fleet-copy'
import type { FleetForm, FleetFormErrors, FleetModelChoiceForm, FleetPlacementMode, FleetTriggerKind, FleetWorkspaceKind } from '../fleet-form'
import {
  FLEET_CRON_MAX,
  FLEET_EFFORT_MAX,
  FLEET_MACHINE_ID_MAX,
  FLEET_MODEL_MAX,
  FLEET_NAME_MAX,
  FLEET_REPOSITORY_MAX,
  browserTimeZones,
  changedSchedulePatch,
  defaultFleetForm,
  defaultTimeZone,
  draftFromFleetForm,
  fallbackModelKey,
  fleetFormFromSchedule,
  formatTriggerMoment,
  pathMachineKey,
  pathPathKey,
  preferredModelKey,
  pendingMachineIds,
  toggleFleetDependency,
  validateTriggerForm
} from '../fleet-form'
import { FLEET_PREVIEW_COUNT, previewFleetTrigger } from '../fleet-clock-adapter'
import { ModalFrame, requestModalClose } from './ModalFrame'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { FieldMessage } from './primitives/FieldMessage'
import { IconButton } from './primitives/IconButton'
import { Icon } from './primitives/Icon'
import { Notice } from './primitives/Notice'
import { Segmented } from './primitives/Segmented'

const TRIGGER_KINDS: readonly FleetTriggerKind[] = ['once', 'interval', 'daily', 'weekly', 'monthly', 'cron']
const WORKSPACE_KINDS: readonly FleetWorkspaceKind[] = ['git_repo', 'machine_paths']
const PLACEMENT_MODES: readonly FleetPlacementMode[] = ['auto', 'prefer', 'fixed']
const OVERLAP_POLICIES: readonly ScheduleOverlapPolicy[] = ['skip', 'queue_once']
const NOTIFICATION_POLICIES: readonly FleetNotificationPolicy[] = ['always', 'failure', 'agent', 'never']
const NOTIFICATION_CHANNELS: readonly FleetNotificationChannel[] = ['desktop', 'iphone', 'center']
const INTERVAL_UNITS: readonly FleetIntervalUnit[] = ['minutes', 'hours', 'days', 'weeks']
const DEFAULT_CHANNEL: FleetNotificationChannel = 'center'

function switchTriggerKind(trigger: FleetForm['trigger'], kind: FleetTriggerKind): FleetForm['trigger'] {
  if (kind === trigger.kind) return trigger
  if (kind === 'cron') {
    return { ...trigger, kind, expression: trigger.kind === 'cron' ? trigger.expression : compiledExpression(trigger) }
  }
  return { ...trigger, kind, time: trigger.time || '09:00', weekday: trigger.weekday || '1', monthDay: trigger.monthDay || '1' }
}

function compiledExpression(trigger: FleetForm['trigger']): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(trigger.time.trim())
  if (!match) return trigger.expression || '0 9 * * *'
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (trigger.kind === 'weekly') return `${minute} ${hour} * * ${trigger.weekday || '1'}`
  if (trigger.kind === 'monthly') return `${minute} ${hour} ${Number(trigger.monthDay) || 1} * *`
  return `${minute} ${hour} * * *`
}

function swap<T>(items: readonly T[], left: number, right: number): T[] {
  if (right < 0 || right >= items.length || left < 0 || left >= items.length) return [...items]
  const next = [...items]
  const value = next[left]
  next[left] = next[right]
  next[right] = value
  return next
}

function blankModel(provider: ProviderId): FleetModelChoiceForm {
  return { provider, model: '', effort: '' }
}

function fieldError(errors: FleetFormErrors, key: string, show: boolean): string | undefined {
  return show ? errors[key] : undefined
}

export function FleetScheduleEditor({
  schedule,
  initialDraft,
  schedules,
  machines,
  machinesError,
  copy,
  onSubmit,
  onClose
}: {
  schedule: Schedule | null
  initialDraft?: ScheduleDraft
  schedules: readonly Schedule[]
  machines: readonly MachineSummary[]
  machinesError: string | null
  copy: FleetCopy
  /** Returns an error message to keep the dialog open, or null after a successful save. */
  onSubmit: (draft: ScheduleDraft) => Promise<string | null>
  onClose: () => void
}): JSX.Element {
  const titleId = useId()
  const formRef = useRef<HTMLFormElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const onceRef = useRef<HTMLInputElement>(null)
  const machineListId = useId()
  const timezoneListId = useId()
  const pathMachineListId = useId()
  const [form, setForm] = useState<FleetForm>(() => {
    const source = schedule ?? initialDraft
    return source ? fleetFormFromSchedule(source) : defaultFleetForm(Date.now(), defaultTimeZone())
  })
  const [submittedAt, setSubmittedAt] = useState<number | null>(() => initialDraft ? Date.now() : null)
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const timeZones = useMemo(() => browserTimeZones(), [])

  const now = Date.now()
  const validation = draftFromFleetForm(form, copy, now)
  const show = submittedAt !== null
  const errors = validation.errors
  const triggerCheck = validateTriggerForm(form.trigger, copy)
  const preview = triggerCheck.trigger ? previewFleetTrigger(triggerCheck.trigger, now, FLEET_PREVIEW_COUNT) : null
  const pendingMachines = pendingMachineIds(form)
  // The visible page can omit dependencies. Keep original choices mounted
  // after unchecking so keyboard focus and the option to reselect survive.
  const dependencyNames = new Map(schedules.map(item => [item.id, item.name]))
  const originalDependencies = schedule?.dependsOn ?? initialDraft?.dependsOn ?? []
  const dependencyIds = new Set([...originalDependencies, ...dependencyNames.keys(), ...form.dependsOn])
  if (schedule) dependencyIds.delete(schedule.id)

  const patch = <K extends keyof FleetForm,>(key: K, value: FleetForm[K]): void => {
    setForm((current) => ({ ...current, [key]: value }))
  }
  const patchTrigger = <K extends keyof FleetForm['trigger'],>(key: K, value: FleetForm['trigger'][K]): void => {
    setForm((current) => ({ ...current, trigger: { ...current.trigger, [key]: value } }))
  }
  const patchPreferred = <K extends keyof FleetModelChoiceForm,>(key: K, value: FleetModelChoiceForm[K]): void => {
    setForm((current) => ({ ...current, preferred: { ...current.preferred, [key]: value } }))
  }
  const patchFallback = <K extends keyof FleetModelChoiceForm,>(index: number, key: K, value: FleetModelChoiceForm[K]): void => {
    setForm((current) => ({
      ...current,
      fallbacks: current.fallbacks.map((choice, at) => (at === index ? { ...choice, [key]: value } : choice))
    }))
  }
  const setTriggerKind = (kind: FleetTriggerKind): void => {
    setForm((current) => ({ ...current, trigger: switchTriggerKind(current.trigger, kind) }))
  }
  const setWorkspaceKind = (kind: FleetWorkspaceKind): void => {
    setForm((current) => ({
      ...current,
      workspaceKind: kind,
      paths: current.paths.length > 0 ? current.paths : [{ machineId: '', path: '' }]
    }))
  }
  const setPlacementMode = (mode: FleetPlacementMode): void => {
    setForm((current) => ({ ...current, placementMode: mode }))
  }
  const setNotificationPolicy = (policy: FleetNotificationPolicy): void => {
    setForm((current) => ({
      ...current,
      notificationPolicy: policy,
      notificationChannels:
        policy === 'never' ? [] : current.notificationChannels.length > 0 ? current.notificationChannels : [DEFAULT_CHANNEL]
    }))
  }
  const toggleChannel = (channel: FleetNotificationChannel, checked: boolean): void => {
    setForm((current) => ({
      ...current,
      notificationChannels: checked
        ? [...current.notificationChannels.filter((item) => item !== channel), channel]
        : current.notificationChannels.filter((item) => item !== channel)
    }))
  }
  const updatePath = (index: number, key: 'machineId' | 'path', value: string): void => {
    setForm((current) => ({
      ...current,
      paths: current.paths.map((row, at) => (at === index ? { ...row, [key]: value } : row))
    }))
  }
  const addPathRow = (): void => {
    setForm((current) => ({ ...current, paths: [...current.paths, { machineId: '', path: '' }] }))
  }
  const removePathRow = (index: number): void => {
    setForm((current) => ({ ...current, paths: current.paths.filter((_, at) => at !== index) }))
  }

  const addMachineId = (rawValue?: string): void => {
    setForm((current) => {
      const raw = (rawValue ?? current.machineDraft).trim()
      if (raw.length === 0) return current
      const machineIds = current.machineIds.includes(raw) ? current.machineIds : [...current.machineIds, raw]
      return { ...current, machineIds, machineDraft: rawValue === undefined ? '' : current.machineDraft }
    })
  }
  const removeMachineId = (id: string): void => {
    setForm((current) => ({ ...current, machineIds: current.machineIds.filter((item) => item !== id) }))
  }
  const moveMachineId = (index: number, delta: -1 | 1): void => {
    setForm((current) => ({ ...current, machineIds: swap(current.machineIds, index, index + delta) }))
  }

  const addFallback = (): void => {
    setForm((current) => {
      if (current.fallbacks.length >= FLEET_MAX_MODEL_FALLBACKS) return current
      return { ...current, fallbacks: [...current.fallbacks, blankModel(current.preferred.provider)] }
    })
  }
  const removeFallback = (index: number): void => {
    setForm((current) => ({ ...current, fallbacks: current.fallbacks.filter((_, at) => at !== index) }))
  }
  const moveFallback = (index: number, delta: -1 | 1): void => {
    setForm((current) => ({ ...current, fallbacks: swap(current.fallbacks, index, index + delta) }))
  }

  const focusFirstInvalid = (): void => {
    window.requestAnimationFrame(() => {
      const target = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
      target?.focus()
    })
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (saving) return
    // A once trigger may have expired since the last render, even on a retry
    // with unchanged fields. Recheck and render its error before restoring focus.
    const checkedAt = Date.now()
    setSubmittedAt(checkedAt)
    setSubmitError(null)
    const result = draftFromFleetForm(form, copy, checkedAt)
    if (!result.draft) {
      focusFirstInvalid()
      return
    }
    if (schedule && changedSchedulePatch(schedule, result.draft) === null) {
      setSubmitError(copy.validation.noChanges)
      return
    }
    setSaving(true)
    void onSubmit(result.draft).then((error) => {
      setSaving(false)
      if (error) setSubmitError(error)
    })
  }

  const errorText = (key: string): string | undefined => fieldError(errors, key, show)
  const joinErrors = (...keys: string[]): string | undefined => {
    const list = keys.map(errorText).filter((value): value is string => Boolean(value))
    return list.length > 0 ? list.join(' · ') : undefined
  }
  const invalid = (key: string): true | undefined => (errorText(key) ? true : undefined)

  return (
    <ModalFrame
      labelledBy={titleId}
      initialFocusRef={initialDraft?.trigger.kind === 'once' ? onceRef : nameRef}
      className="fleet-editor-modal"
      closeDisabled={saving}
      onClose={onClose}
    >
      <form ref={formRef} className="fleet-editor-form" onSubmit={submit} noValidate>
        <div className="modal-head">
          <b id={titleId}>{schedule ? copy.editor.editTitle : copy.editor.createTitle}</b>
          <ModalCloseButton aria-label={copy.editor.closeLabel} disabled={saving} onClick={() => requestModalClose()} />
        </div>

        <div className="modal-body fleet-editor-body">
          <section className="fleet-editor-section" aria-labelledby={`${titleId}-basics`}>
            <h3 id={`${titleId}-basics`}>{copy.editor.sections.basics}</h3>
            <label className="fleet-field">
              <span className="fleet-field-label">{copy.editor.name}</span>
              <input
                ref={nameRef}
                type="text"
                value={form.name}
                maxLength={FLEET_NAME_MAX}
                placeholder={copy.editor.namePlaceholder}
                aria-invalid={invalid('name')}
                onChange={(event) => patch('name', event.target.value)}
              />
            </label>
            <FieldMessage tone="error" role="alert">{errorText('name')}</FieldMessage>
            <label className="fleet-field">
              <span className="fleet-field-label">{copy.editor.prompt}</span>
              <textarea
                rows={5}
                value={form.prompt}
                placeholder={copy.editor.promptPlaceholder}
                aria-invalid={invalid('prompt')}
                onChange={(event) => patch('prompt', event.target.value)}
              />
            </label>
            <div className="fleet-field-meta">
              <FieldMessage tone="error" role="alert">{errorText('prompt')}</FieldMessage>
              <span className="fleet-hint">{copy.editor.promptSize(new TextEncoder().encode(form.prompt).length, FLEET_MAX_PROMPT_BYTES)}</span>
            </div>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-trigger`}>
            <h3 id={`${titleId}-trigger`}>{copy.editor.sections.trigger}</h3>
            <Segmented
              label={copy.trigger.label}
              value={form.trigger.kind}
              onChange={setTriggerKind}
              options={TRIGGER_KINDS.map((kind) => ({ value: kind, label: copy.trigger.kinds[kind] }))}
            />
            <p className="fleet-hint">{copy.trigger.hint}</p>
            {form.trigger.kind === 'once' && (
              <div className="fleet-subsection" onFocus={(event) => {
                if (invalid('onceAt')) event.currentTarget.scrollIntoView({ block: 'nearest' })
              }}>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.onceAt}</span>
                  <input
                    ref={onceRef}
                    type="datetime-local"
                    step={60}
                    value={form.trigger.onceAt}
                    aria-invalid={invalid('onceAt')}
                    aria-describedby={invalid('onceAt') ? `${titleId}-once-error` : undefined}
                    onChange={(event) => patchTrigger('onceAt', event.target.value)}
                  />
                </label>
                <FieldMessage id={`${titleId}-once-error`} tone="error" role="alert">{errorText('onceAt')}</FieldMessage>
              </div>
            )}
            {form.trigger.kind === 'interval' && (
              <div className="fleet-field-grid fleet-field-grid--three">
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.intervalEvery}</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="any"
                    value={form.trigger.intervalValue}
                    aria-invalid={invalid('intervalValue')}
                    onChange={(event) => patchTrigger('intervalValue', event.target.value)}
                  />
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.intervalUnit}</span>
                  <select
                    value={form.trigger.intervalUnit}
                    onChange={(event) => patchTrigger('intervalUnit', event.target.value as FleetIntervalUnit)}
                  >
                    {INTERVAL_UNITS.map((unit) => (
                      <option key={unit} value={unit}>{copy.trigger.intervalUnits[unit]}</option>
                    ))}
                  </select>
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.intervalAnchor}</span>
                  <input
                    type="datetime-local"
                    step={60}
                    value={form.trigger.intervalAnchor}
                    aria-invalid={invalid('intervalAnchor')}
                    onChange={(event) => patchTrigger('intervalAnchor', event.target.value)}
                  />
                </label>
              </div>
            )}
            {(form.trigger.kind === 'daily' || form.trigger.kind === 'weekly' || form.trigger.kind === 'monthly') && (
              <div className="fleet-field-grid fleet-field-grid--three">
                {form.trigger.kind === 'weekly' && (
                  <label className="fleet-field">
                    <span className="fleet-field-label">{copy.trigger.weeklyDay}</span>
                    <select
                      value={form.trigger.weekday}
                      aria-invalid={invalid('weekday')}
                      onChange={(event) => patchTrigger('weekday', event.target.value)}
                    >
                      {copy.trigger.weekdays.map((label, index) => (
                        <option key={label} value={String(index)}>{label}</option>
                      ))}
                    </select>
                  </label>
                )}
                {form.trigger.kind === 'monthly' && (
                  <label className="fleet-field">
                    <span className="fleet-field-label">{copy.trigger.monthlyDay}</span>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      step={1}
                      value={form.trigger.monthDay}
                      aria-invalid={invalid('monthDay')}
                      onChange={(event) => patchTrigger('monthDay', event.target.value)}
                    />
                  </label>
                )}
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.dailyTime}</span>
                  <input
                    type="time"
                    value={form.trigger.time}
                    aria-invalid={invalid('time')}
                    onChange={(event) => patchTrigger('time', event.target.value)}
                  />
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.timezone}</span>
                  <input
                    type="text"
                    list={timezoneListId}
                    value={form.trigger.timezone}
                    placeholder={copy.trigger.timezonePlaceholder}
                    aria-invalid={invalid('timezone')}
                    onChange={(event) => patchTrigger('timezone', event.target.value)}
                  />
                </label>
              </div>
            )}
            {form.trigger.kind === 'cron' && (
              <div className="fleet-field-grid fleet-field-grid--three">
                <label className="fleet-field fleet-field--wide">
                  <span className="fleet-field-label">{copy.trigger.cronExpression}</span>
                  <input
                    type="text"
                    value={form.trigger.expression}
                    maxLength={FLEET_CRON_MAX}
                    placeholder={copy.trigger.cronPlaceholder}
                    spellCheck={false}
                    aria-invalid={invalid('expression')}
                    onChange={(event) => patchTrigger('expression', event.target.value)}
                  />
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.trigger.timezone}</span>
                  <input
                    type="text"
                    list={timezoneListId}
                    value={form.trigger.timezone}
                    placeholder={copy.trigger.timezonePlaceholder}
                    aria-invalid={invalid('timezone')}
                    onChange={(event) => patchTrigger('timezone', event.target.value)}
                  />
                </label>
              </div>
            )}
            {form.trigger.kind !== 'once' && (
              <FieldMessage tone="error" role="alert">
                {form.trigger.kind === 'interval'
                  ? joinErrors('intervalValue', 'intervalAnchor')
                  : form.trigger.kind === 'cron'
                    ? joinErrors('expression', 'timezone')
                    : joinErrors('time', 'weekday', 'monthDay', 'timezone')}
              </FieldMessage>
            )}
            <p className="fleet-hint">{copy.trigger.timezoneHint}</p>
            <p className="fleet-hint">
              {form.trigger.kind === 'cron'
                ? copy.trigger.cronHint
                : copy.trigger.localTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}
            </p>
            {form.trigger.kind === 'interval' && <p className="fleet-hint">{copy.trigger.anchorHint}</p>}
            {form.trigger.kind === 'monthly' && <p className="fleet-hint">{copy.trigger.monthlyDayHint}</p>}
            <datalist id={timezoneListId}>
              {timeZones.map((zone) => <option key={zone} value={zone} />)}
            </datalist>
            <div className="fleet-preview" aria-live="polite">
              <span className="fleet-field-label">{copy.trigger.preview}</span>
              {triggerCheck.trigger === null ? (
                <p className="fleet-hint">{copy.trigger.previewUnavailable}</p>
              ) : preview?.status === 'failed' ? (
                <p className="fleet-hint">{copy.trigger.previewFailed}</p>
              ) : !preview || preview.occurrences.length === 0 ? (
                <p className="fleet-hint">{copy.trigger.previewEmpty}</p>
              ) : (
                <ol className="fleet-preview-list">
                  {preview.occurrences.map((ms) => (
                    <li key={ms}>{formatTriggerMoment(ms, triggerCheck.trigger!, copy)}</li>
                  ))}
                </ol>
              )}
            </div>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-workspace`}>
            <h3 id={`${titleId}-workspace`}>{copy.editor.sections.workspace}</h3>
            <Segmented
              label={copy.workspace.label}
              value={form.workspaceKind}
              onChange={setWorkspaceKind}
              options={WORKSPACE_KINDS.map((kind) => ({ value: kind, label: copy.workspace.kinds[kind] }))}
            />
            {form.workspaceKind === 'git_repo' && (
              <>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.workspace.repository}</span>
                  <input
                    type="text"
                    value={form.repository}
                    maxLength={FLEET_REPOSITORY_MAX}
                    placeholder={copy.workspace.repositoryPlaceholder}
                    aria-invalid={invalid('repository')}
                    onChange={(event) => patch('repository', event.target.value)}
                  />
                </label>
                <FieldMessage tone="error" role="alert">{errorText('repository')}</FieldMessage>
              </>
            )}
            <label className="fleet-field">
              <span className="fleet-field-label">{copy.workspace.branch}</span>
              <input
                type="text"
                value={form.branch}
                placeholder={copy.workspace.branchPlaceholder}
                aria-invalid={invalid('branch')}
                onChange={(event) => patch('branch', event.target.value)}
              />
            </label>
            <FieldMessage tone="error" role="alert">{errorText('branch')}</FieldMessage>
            <div className="fleet-subsection">
              <span className="fleet-field-label">
                {form.workspaceKind === 'git_repo' ? copy.workspace.pathsOptional : copy.workspace.paths}
              </span>
              {form.paths.length === 0 && <p className="fleet-hint">{copy.workspace.emptyPaths}</p>}
              <datalist id={pathMachineListId}>
                {machines.map((machine) => <option key={machine.id} value={machine.id}>{machine.name}</option>)}
              </datalist>
              {form.paths.map((row, index) => (
                <div className="fleet-path-row" key={index}>
                  <label className="fleet-field">
                    <span className="fleet-field-label">{copy.workspace.machine}</span>
                    <input
                      type="text"
                      list={pathMachineListId}
                      value={row.machineId}
                      maxLength={FLEET_MACHINE_ID_MAX}
                      placeholder={copy.workspace.machinePlaceholder}
                      aria-invalid={invalid(pathMachineKey(index))}
                      onChange={(event) => updatePath(index, 'machineId', event.target.value)}
                    />
                  </label>
                  <label className="fleet-field">
                    <span className="fleet-field-label">{copy.workspace.path}</span>
                    <input
                      type="text"
                      value={row.path}
                      placeholder={copy.workspace.pathPlaceholder}
                      aria-invalid={invalid(pathPathKey(index))}
                      onChange={(event) => updatePath(index, 'path', event.target.value)}
                    />
                  </label>
                  <IconButton
                    label={copy.workspace.removePath(index)}
                    title={copy.workspace.removePath(index)}
                    onClick={() => removePathRow(index)}
                  >
                    <Icon name="trash" />
                  </IconButton>
                  <FieldMessage tone="error" role="alert">
                    {errorText(pathMachineKey(index)) ?? errorText(pathPathKey(index))}
                  </FieldMessage>
                </div>
              ))}
              <div>
                <Button size="sm" disabled={form.paths.length >= FLEET_MAX_PATH_MAPPINGS} onClick={addPathRow}>
                  <Icon name="plus" /> {copy.workspace.addPath}
                </Button>
              </div>
              <FieldMessage tone="error" role="alert">{errorText('paths')}</FieldMessage>
            </div>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-placement`}>
            <h3 id={`${titleId}-placement`}>{copy.editor.sections.placement}</h3>
            <Segmented
              label={copy.placement.label}
              value={form.placementMode}
              onChange={setPlacementMode}
              options={PLACEMENT_MODES.map((mode) => ({ value: mode, label: copy.placement.modes[mode] }))}
            />
            <p className="fleet-hint">{copy.placement.hints[form.placementMode]}</p>
            {form.placementMode !== 'auto' && (
              <>
                <span className="fleet-field-label">{copy.placement.machines}</span>
                {machinesError && (
                  <Notice tone="warn" size="sm" role="status">
                    {copy.placement.machinesReadFailed(machinesError || copy.errors.unknown)}
                  </Notice>
                )}
                {machines.length === 0 && <p className="fleet-hint">{copy.placement.noMachines}</p>}
                {machines.length > 0 && (
                  <div className="fleet-machine-suggestions">
                    {machines.map((machine) => (
                      <button
                        key={machine.id}
                        type="button"
                        className="fleet-machine-chip"
                        disabled={pendingMachines.includes(machine.id)}
                        onClick={() => addMachineId(machine.id)}
                      >
                        {copy.placement.machineOption(machine.name, machine.id, copy.placement.availability[machine.availability])}
                      </button>
                    ))}
                  </div>
                )}
                {form.machineIds.length > 0 && (
                  <ol className="fleet-machine-list">
                    {form.machineIds.map((id, index) => (
                      <li key={id}>
                        <span className="fleet-machine-id">{id}</span>
                        <IconButton
                          label={copy.common.moveUp}
                          title={copy.common.moveUp}
                          disabled={index === 0}
                          onClick={() => moveMachineId(index, -1)}
                        >
                          <Icon name="chevronUp" />
                        </IconButton>
                        <IconButton
                          label={copy.common.moveDown}
                          title={copy.common.moveDown}
                          disabled={index === form.machineIds.length - 1}
                          onClick={() => moveMachineId(index, 1)}
                        >
                          <Icon name="chevronDown" />
                        </IconButton>
                        <IconButton
                          label={copy.placement.removeMachine(id)}
                          title={copy.placement.removeMachine(id)}
                          onClick={() => removeMachineId(id)}
                        >
                          <Icon name="x" />
                        </IconButton>
                      </li>
                    ))}
                  </ol>
                )}
                <div className="fleet-inline-add">
                  <label className="fleet-field">
                    <span className="fleet-field-label">{copy.placement.machineId}</span>
                    <input
                      type="text"
                      list={machineListId}
                      value={form.machineDraft}
                      maxLength={FLEET_MACHINE_ID_MAX}
                      placeholder={copy.placement.machineIdPlaceholder}
                      onChange={(event) => patch('machineDraft', event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter') return
                        event.preventDefault()
                        addMachineId()
                      }}
                    />
                  </label>
                  <Button size="sm" onClick={() => addMachineId()}>
                    <Icon name="plus" /> {copy.placement.addMachine}
                  </Button>
                </div>
                <datalist id={machineListId}>
                  {machines.map((machine) => <option key={machine.id} value={machine.id}>{machine.name}</option>)}
                </datalist>
                <FieldMessage tone="error" role="alert">{errorText('placement')}</FieldMessage>
              </>
            )}
            <label className="fleet-check">
              <input
                type="checkbox"
                checked={form.strict}
                onChange={(event) => patch('strict', event.target.checked)}
              />
              <span>
                <b>{copy.placement.strict}</b>
                <span className="fleet-hint">{copy.placement.strictHint}</span>
              </span>
            </label>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-models`}>
            <h3 id={`${titleId}-models`}>{copy.editor.sections.models}</h3>
            <fieldset className="fleet-fieldset">
              <legend>{copy.models.preferred}</legend>
              <div className="fleet-field-grid fleet-field-grid--three">
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.models.provider}</span>
                  <select
                    value={form.preferred.provider}
                    aria-invalid={invalid(preferredModelKey('provider'))}
                    onChange={(event) => patchPreferred('provider', event.target.value as ProviderId)}
                  >
                    {FLEET_PROVIDER_IDS.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
                  </select>
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.models.model}</span>
                  <input
                    type="text"
                    value={form.preferred.model}
                    maxLength={FLEET_MODEL_MAX}
                    placeholder={copy.models.modelPlaceholder}
                    aria-invalid={invalid(preferredModelKey('model'))}
                    onChange={(event) => patchPreferred('model', event.target.value)}
                  />
                </label>
                <label className="fleet-field">
                  <span className="fleet-field-label">{copy.models.effort}</span>
                  <input
                    type="text"
                    value={form.preferred.effort}
                    maxLength={FLEET_EFFORT_MAX}
                    placeholder={copy.models.effortPlaceholder}
                    aria-invalid={invalid(preferredModelKey('effort'))}
                    onChange={(event) => patchPreferred('effort', event.target.value)}
                  />
                </label>
              </div>
              <FieldMessage tone="error" role="alert">
                {errorText(preferredModelKey('model')) ?? errorText(preferredModelKey('provider')) ?? errorText(preferredModelKey('effort'))}
              </FieldMessage>
            </fieldset>

            <div className="fleet-fallbacks">
              <span className="fleet-field-label">{copy.models.fallbacks}</span>
              {form.fallbacks.length === 0 && <p className="fleet-hint">{copy.models.none}</p>}
              {form.fallbacks.map((choice, index) => (
                <fieldset className="fleet-fieldset fleet-fallback" key={index}>
                  <legend>{copy.models.fallback(index)}</legend>
                  <div className="fleet-field-grid fleet-field-grid--three">
                    <label className="fleet-field">
                      <span className="fleet-field-label">{copy.models.provider}</span>
                      <select
                        value={choice.provider}
                        aria-invalid={invalid(fallbackModelKey(index, 'provider'))}
                        onChange={(event) => patchFallback(index, 'provider', event.target.value as ProviderId)}
                      >
                        {FLEET_PROVIDER_IDS.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
                      </select>
                    </label>
                    <label className="fleet-field">
                      <span className="fleet-field-label">{copy.models.model}</span>
                      <input
                        type="text"
                        value={choice.model}
                        maxLength={FLEET_MODEL_MAX}
                        placeholder={copy.models.modelPlaceholder}
                        aria-invalid={invalid(fallbackModelKey(index, 'model'))}
                        onChange={(event) => patchFallback(index, 'model', event.target.value)}
                      />
                    </label>
                    <label className="fleet-field">
                      <span className="fleet-field-label">{copy.models.effort}</span>
                      <input
                        type="text"
                        value={choice.effort}
                        maxLength={FLEET_EFFORT_MAX}
                        placeholder={copy.models.effortPlaceholder}
                        aria-invalid={invalid(fallbackModelKey(index, 'effort'))}
                        onChange={(event) => patchFallback(index, 'effort', event.target.value)}
                      />
                    </label>
                  </div>
                  <div className="fleet-fallback-actions">
                    <IconButton
                      label={copy.common.moveUp}
                      title={copy.common.moveUp}
                      disabled={index === 0}
                      onClick={() => moveFallback(index, -1)}
                    >
                      <Icon name="chevronUp" />
                    </IconButton>
                    <IconButton
                      label={copy.common.moveDown}
                      title={copy.common.moveDown}
                      disabled={index === form.fallbacks.length - 1}
                      onClick={() => moveFallback(index, 1)}
                    >
                      <Icon name="chevronDown" />
                    </IconButton>
                    <IconButton
                      label={copy.models.removeFallback(index)}
                      title={copy.models.removeFallback(index)}
                      onClick={() => removeFallback(index)}
                    >
                      <Icon name="trash" />
                    </IconButton>
                  </div>
                  <FieldMessage tone="error" role="alert">
                    {errorText(fallbackModelKey(index, 'model')) ??
                      errorText(fallbackModelKey(index, 'provider')) ??
                      errorText(fallbackModelKey(index, 'effort'))}
                  </FieldMessage>
                </fieldset>
              ))}
              <div>
                <Button
                  size="sm"
                  disabled={form.fallbacks.length >= FLEET_MAX_MODEL_FALLBACKS}
                  onClick={addFallback}
                >
                  <Icon name="plus" /> {copy.models.addFallback}
                </Button>
              </div>
              <FieldMessage tone="error" role="alert">{errorText('fallbacks')}</FieldMessage>
            </div>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-dependencies`}>
            <h3 id={`${titleId}-dependencies`}>{copy.editor.sections.dependencies}</h3>
            <p className="fleet-hint">{copy.dependencies.hint}</p>
            {dependencyIds.size === 0 ? (
              <p className="fleet-hint">{copy.dependencies.empty}</p>
            ) : (
              <div className="fleet-dependency-list" role="group" aria-label={copy.dependencies.label}>
                {[...dependencyIds].map((id) => {
                  const name = dependencyNames.get(id)
                  return (
                    <label className="fleet-check" key={id}>
                      <input
                        type="checkbox"
                        value={id}
                        checked={form.dependsOn.includes(id)}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked
                          setForm(current => toggleFleetDependency(current, id, checked))
                        }}
                      />
                      <span>
                        {name ? copy.dependencies.option(name) : copy.dependencies.unlisted}
                        <span className="fleet-hint">{copy.dependencies.idLabel} <bdi className="fleet-mono">{id}</bdi></span>
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
            <FieldMessage tone="error" role="alert">{errorText('dependsOn')}</FieldMessage>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-overlap`}>
            <h3 id={`${titleId}-overlap`}>{copy.editor.sections.overlap}</h3>
            <fieldset className="fleet-fieldset">
              <legend>{copy.overlap.label}</legend>
              {OVERLAP_POLICIES.map((policy) => (
                <label className="fleet-check" key={policy}>
                  <input
                    type="radio"
                    name={`${titleId}-overlap`}
                    checked={form.overlap === policy}
                    onChange={() => patch('overlap', policy)}
                  />
                  <span>
                    <b>{copy.overlap.options[policy]}</b>
                    <span className="fleet-hint">{copy.overlap.hints[policy]}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          </section>

          <section className="fleet-editor-section" aria-labelledby={`${titleId}-notification`}>
            <h3 id={`${titleId}-notification`}>{copy.editor.sections.notification}</h3>
            <label className="fleet-field">
              <span className="fleet-field-label">{copy.notification.policy}</span>
              <select
                value={form.notificationPolicy}
                onChange={(event) => setNotificationPolicy(event.target.value as FleetNotificationPolicy)}
              >
                {NOTIFICATION_POLICIES.map((policy) => (
                  <option key={policy} value={policy}>{copy.notification.policies[policy]}</option>
                ))}
              </select>
            </label>
            <p className="fleet-hint">{copy.notification.policyHints[form.notificationPolicy]}</p>
            <fieldset className="fleet-fieldset" disabled={form.notificationPolicy === 'never'}>
              <legend>{copy.notification.channels}</legend>
              <div className="fleet-channel-list">
                {NOTIFICATION_CHANNELS.map((channel) => (
                  <label className="fleet-check" key={channel}>
                    <input
                      type="checkbox"
                      checked={form.notificationChannels.includes(channel)}
                      disabled={form.notificationPolicy === 'never'}
                      onChange={(event) => toggleChannel(channel, event.target.checked)}
                    />
                    <span>{copy.notification.channelLabels[channel]}</span>
                  </label>
                ))}
              </div>
              {form.notificationPolicy === 'never' && <p className="fleet-hint">{copy.notification.channelsLocked}</p>}
            </fieldset>
            <FieldMessage tone="error" role="alert">{errorText('notification')}</FieldMessage>
          </section>
        </div>

        <footer className="modal-foot fleet-editor-foot">
          <FieldMessage tone="error" role="alert">{submitError}</FieldMessage>
          <div className="fleet-editor-actions">
            <Button disabled={saving} onClick={() => requestModalClose()}>{copy.editor.cancel}</Button>
            <Button variant="primary" type="submit" disabled={saving} aria-busy={saving || undefined}>
              <BusyLabel busy={saving}>{schedule ? copy.editor.submitEdit : copy.editor.submitCreate}</BusyLabel>
            </Button>
          </div>
        </footer>
      </form>
    </ModalFrame>
  )
}
