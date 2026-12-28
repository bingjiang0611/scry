#!/usr/bin/env node
/**
 * Fleet schedule smoke: drives the real desktop Fleet UI inside an isolated Scry test
 * instance (smoke Providers, empty HOME, generated workspace) and verifies the SQLite
 * side effects in that instance's fleet database.
 *
 * User path: sidebar entry -> New schedule -> once (future) -> pause -> edit -> resume
 * -> app restart readback -> delete. This path never starts a Provider turn.
 * --manual also checks copying an expired plan, a failed attempt and a completed smoke Provider run.
 *
 * Usage: node scripts/fleet-schedule-smoke.mjs [--manual] [--keep-instance] [--help]
 * The integrator runs this after the build/runtime is ready; this file never touches
 * real userData, real HOME credentials, or any instance it did not start itself.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withUiSession } from './dev-cli/ui.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const scryDev = join(repoRoot, 'bin', 'scry-dev')
const REPOSITORY = 'github.com/scry-smoke/fleet-schedule-smoke'
const REPOSITORY_REMOTE = 'https://github.com/scry-smoke/fleet-schedule-smoke.git'
const WORKSPACE_INPUT = '.fleet-editor-section:nth-of-type(3) input[type="text"]'
const MODEL_INPUT = '.fleet-editor-section:nth-of-type(5) fieldset.fleet-fieldset input[type="text"]'

export class SmokeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SmokeError'
  }
}

export function check(condition, message) {
  if (!condition) throw new SmokeError(message)
}

export function isWithin(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  const rel = relative(resolve(parent), resolve(child))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Format a local Date as the value accepted by <input type="datetime-local" step="60">. */
export function localDateTimeInput(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Inverse of localDateTimeInput for the renderer's local timezone (same host as the script). */
export function epochFromLocalDateTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) throw new SmokeError(`invalid datetime-local value: ${value}`)
  const [, year, month, day, hour, minute] = match.map(Number)
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

/** A once trigger at least `leadMs` in the future, truncated to whole minutes. */
export function planFutureOnce(nowMs, leadMs = 2 * 86_400_000) {
  const at = Math.floor((nowMs + leadMs) / 60_000) * 60_000
  return { input: localDateTimeInput(at), at }
}

/** Accept only an instance that lives under its own temp root with an isolated HOME/workspace/userData. */
export function assertIsolatedInstance(record) {
  const paths = record?.paths
  check(typeof record?.id === 'string' && record.id.length > 0, 'app start did not return an instance id')
  check(paths && typeof paths.root === 'string', 'app start did not return instance paths')
  for (const key of ['userDataDir', 'workspace', 'homeDir', 'daemonStateDir']) {
    check(isWithin(paths.root, paths[key]), `${key} is not inside the instance root (${String(paths[key])})`)
  }
  check(paths.root !== process.env.HOME, 'instance root must not be the real HOME')
  check(paths.homeDir !== process.env.HOME, 'instance HOME must not be the real HOME')
  const mode = record.providerMode ?? record.effectiveMode ?? record.config?.providerMode
  const homeMode = record.homeMode ?? record.config?.homeMode
  check(mode === 'smoke', `expected smoke Provider mode, got ${String(mode)}`)
  check(homeMode === 'empty', `expected empty HOME mode, got ${String(homeMode)}`)
  check(record.isolation?.home === 'isolated', `HOME is not isolated: ${String(record.isolation?.home)}`)
  check(record.isolation?.userData === 'isolated', `userData is not isolated: ${String(record.isolation?.userData)}`)
  check(record.isolation?.workspace === 'isolated', `workspace is not isolated: ${String(record.isolation?.workspace)}`)
  check(record.isolation?.providerMayWriteRealHome !== true, 'Provider may write real HOME')
  return paths
}

export function parseCliEnvelope(stdout, command) {
  const lines = String(stdout ?? '').trim().split('\n').filter(Boolean)
  let parsed
  for (let index = lines.length - 1; index >= 0 && !parsed; index -= 1) {
    try { parsed = JSON.parse(lines[index]) } catch { /* keep looking for the JSON envelope */ }
  }
  if (!parsed || typeof parsed !== 'object') throw new SmokeError(`${command}: scry-dev did not emit a JSON envelope`)
  if (parsed.ok !== true) {
    const error = parsed.error ?? {}
    throw new SmokeError(`${command}: ${error.message ?? 'command failed'} (${error.code ?? 'unknown_error'})`)
  }
  return parsed
}

/** The editor's date field is a native datetime-local control; Chromium does not accept
 *  inserted text there, so set the value through the prototype setter and fire the same
 *  input/change events a user edit dispatches. Everything else uses pointer + keyboard. */
export function nativeInputValueExpression(selector, value) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) return { ok: false, reason: 'setter_missing' };
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: el.value };
  })()`
}

export function summarizeScheduleRow(row) {
  return {
    id: row.id,
    state: row.state,
    revision: row.revision,
    nextRunAt: row.nextRunAt,
    deletedAt: row.deletedAt,
    name: row.draft?.name,
    prompt: row.draft?.prompt,
    trigger: row.draft?.trigger,
    workspace: row.draft?.workspace,
    model: row.draft?.models?.preferred
  }
}

function cliEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key === 'ELECTRON_RUN_AS_NODE' || key.startsWith('SCRY_')) delete env[key]
  }
  return env
}

async function runCli(args, { timeoutMs = 30_000 } = {}) {
  const command = `scry-dev ${args.join(' ')}`
  let stdout = ''
  let stderr = ''
  try {
    const result = await execFileAsync(scryDev, [...args, '--json'], {
      cwd: repoRoot, env: cliEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8'
    })
    stdout = result.stdout
    stderr = result.stderr
  } catch (error) {
    stdout = String(error?.stdout ?? '')
    stderr = String(error?.stderr ?? '')
    let detail = ''
    try {
      const envelope = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1) ?? 'null')
      if (envelope?.error) detail = `${envelope.error.message ?? 'failed'} (${envelope.error.code ?? 'unknown'})`
    } catch { /* fall through to stderr */ }
    throw new SmokeError(`${command} failed: ${detail || error?.message || 'unknown error'}${stderr ? ` | ${stderr.trim().slice(0, 600)}` : ''}`)
  }
  return parseCliEnvelope(stdout, command)
}

const ui = (id, command, ...args) => runCli(['ui', command, id, ...args]).then((envelope) => envelope.data)

async function evalValue(id, expression) {
  const data = await ui(id, 'eval', expression)
  return data?.value
}

async function waitFor(id, { selector, gone = false, expr, timeoutMs = 20_000 }) {
  const args = ['--timeout', String(timeoutMs)]
  if (selector) args.push('--selector', selector)
  if (expr) args.push('--expr', expr)
  if (gone) args.push('--gone')
  await runCli(['ui', 'wait', id, ...args])
}

async function click(id, selector, index) {
  const args = ['ui', 'click', id, '--selector', selector, '--timeout', '20000']
  if (index !== undefined) args.push('--index', String(index))
  await runCli(args)
}

async function openFleetPage(id) {
  await waitFor(id, { selector: '.sb-workbench-toggle', timeoutMs: 30_000 })
  const expanded = await evalValue(id, `document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'true'`)
  if (!expanded) await click(id, '.sb-workbench-toggle')
  await waitFor(id, { expr: `document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer')?.getAnimations({ subtree: true }).length === 0` })
  await click(id, '[data-nav="fleet"]')
  await waitFor(id, { selector: '.fleet-page' })
}

async function typeInto(id, selector, text) {
  await runCli(['ui', 'type', id, text, '--selector', selector, '--timeout', '20000', '--clear'])
}

async function textOf(id, selector) {
  return String(await evalValue(id, `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() ?? ''`))
}

async function readCard(id) {
  return evalValue(id, `(() => {
    const card = document.querySelector('.fleet-card');
    if (!card) return null;
    const facts = [...card.querySelectorAll('.fleet-card-facts dd')].map((node) => node.textContent?.trim() ?? '');
    return {
      state: card.dataset.state ?? null,
      name: card.querySelector('h3')?.textContent?.trim() ?? '',
      prompt: card.querySelector('.fleet-card-prompt')?.textContent?.trim() ?? '',
      nextRun: facts[1] ?? '',
      actionCount: card.querySelectorAll('.fleet-card-actions button').length
    };
  })()`)
}

async function waitModalClosed(id, selector) {
  try {
    await waitFor(id, { selector, gone: true, timeoutMs: 25_000 })
  } catch (error) {
    const diagnostic = await evalValue(id, `(() => {
      const modal = document.querySelector(${JSON.stringify(selector)});
      return modal ? modal.innerText.slice(0, 2000) : null;
    })()`).catch(() => null)
    throw new SmokeError(`editor did not close after submit: ${diagnostic ?? error.message}`)
  }
}

async function ensureRegisteredWorkspace(paths) {
  const projects = JSON.parse(await readFile(join(paths.userDataDir, 'projects.json'), 'utf8'))
  check(Array.isArray(projects) && projects.some((item) => item?.cwd === paths.workspace), 'generated workspace is not registered in projects.json')
  check(existsSync(join(paths.workspace, '.git')), 'generated workspace is not a git repository')
  const existing = await execFileAsync('git', ['-C', paths.workspace, 'remote', 'get-url', 'origin'], { env: cliEnv() })
    .then((result) => result.stdout.trim())
    .catch(() => null)
  if (existing !== REPOSITORY_REMOTE) {
    const args = existing === null
      ? ['-C', paths.workspace, 'remote', 'add', 'origin', REPOSITORY_REMOTE]
      : ['-C', paths.workspace, 'remote', 'set-url', 'origin', REPOSITORY_REMOTE]
    await execFileAsync('git', args, { env: cliEnv() })
  }
}

async function readFleetDb(paths) {
  const dbPath = join(paths.userDataDir, 'daemon', 'fleet-runtime', 'fleet.sqlite')
  check(existsSync(dbPath), `fleet SQLite database was not created at ${dbPath}`)
  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new SmokeError('node:sqlite is required to inspect the isolated fleet database (Node 22.5+)')
  }
  let lastError
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db.prepare(
        'SELECT id, state, revision, draft_json, next_run_at, deleted_at FROM fleet_schedule ORDER BY created_at ASC'
      ).all()
      const runs = db.prepare(
        'SELECT id, schedule_id, trigger, status, error, session_key, execution_run_id FROM fleet_run ORDER BY rowid'
      ).all()
      return {
        dbPath,
        rows: rows.map((row) => ({
          id: String(row.id),
          state: String(row.state),
          revision: Number(row.revision),
          draft: JSON.parse(String(row.draft_json)),
          nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at),
          deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at)
        })),
        runs,
        runCount: runs.length
      }
    } catch (error) {
      lastError = error
      await new Promise((resolveDelay) => { setTimeout(resolveDelay, 150) })
    } finally {
      db.close()
    }
  }
  throw new SmokeError(`could not read fleet SQLite database: ${lastError?.message ?? lastError}`)
}

async function scheduleDb(paths, scheduleId) {
  const db = await readFleetDb(paths)
  return { ...db, row: db.rows.find((item) => item.id === scheduleId) ?? null }
}

async function createOnce(id, scheduleName, prompt, once, repository) {
  await click(id, '.fleet-head-actions .btn.primary')
  await waitFor(id, { selector: '.fleet-editor-modal' })
  await typeInto(id, '.fleet-editor-section:nth-of-type(1) input[type="text"]', scheduleName)
  await typeInto(id, '.fleet-editor-form textarea', prompt)
  await click(id, '.fleet-editor-section:nth-of-type(2) .segmented button', 0)
  await waitFor(id, { selector: 'input[type="datetime-local"]' })
  const dateSet = await evalValue(id, nativeInputValueExpression('input[type="datetime-local"]', once.input))
  check(dateSet?.ok === true && dateSet.value === once.input, `datetime-local value was not accepted: ${JSON.stringify(dateSet)}`)
  await waitFor(id, { selector: '.fleet-preview-list li' })
  const previewItems = await evalValue(id, `document.querySelectorAll('.fleet-preview-list li').length`)
  check(Number(previewItems) >= 1, 'once trigger preview did not render upcoming occurrences')
  await typeInto(id, WORKSPACE_INPUT, repository)
  await typeInto(id, MODEL_INPUT, 'smoke-model')

  await click(id, '.fleet-editor-actions button[type="submit"]')
  await waitModalClosed(id, '.fleet-editor-modal')
  await waitFor(id, { selector: '.fleet-card[data-state="active"]' })
}

async function verifyExpiredCopy(id, paths, draft, suffix) {
  const host = request => evalValue(id, `window.scry.fleet.request(${JSON.stringify(request)})`)
  const filter = index => click(id, '.fleet-list-toolbar .segmented button', index)
  const remove = async state => {
    const selector = `.fleet-card[data-state="${state}"]`
    await click(id, `${selector} .fleet-card-actions button[aria-label]`)
    await waitFor(id, { selector: '.fleet-delete-modal' })
    await click(id, '.fleet-delete-foot button.danger')
    await waitFor(id, { selector, gone: true })
  }
  const upstream = await host({
    op: 'schedule.create', draft: { ...draft, name: `Upstream ${suffix}` }, clientRequestId: `source-${suffix}`
  })
  check(upstream?.schedule?.state === 'active', 'missing the independent upstream plan')
  const dependencyId = upstream.schedule.id
  const expired = { ...draft, name: `Expired ${suffix}`, dependsOn: [dependencyId], trigger: { kind: 'once', at: Date.now() - 60_000 } }
  // Represent a plan written by an older client. The current editor must not
  // create it, so seed it through the same typed host API that lists it.
  const request = { op: 'schedule.create', draft: expired, clientRequestId: `expired-${suffix}` }
  const result = await host(request)
  check(result?.schedule?.state === 'completed', 'the host did not complete the past one-shot')
  await filter(3)
  await waitFor(id, { selector: '.fleet-card[data-state="completed"]' })
  check(!await evalValue(id, `Boolean(document.querySelector('.fleet-card[data-state="active"]'))`), 'upstream is still on the filtered page')
  const before = await readFleetDb(paths)
  const card = await readCard(id)
  check(card?.name === expired.name && card.actionCount === 4, 'completed schedule offered an invalid action')
  const buttons = '.fleet-card[data-state="completed"] .fleet-card-actions button'
  await click(id, buttons, 1)
  const input = '.fleet-editor-modal input[type="datetime-local"]'
  const invalid = `document.activeElement === document.querySelector('${input}[aria-invalid="true"]')`
  await waitFor(id, { selector: input })
  await waitFor(id, { expr: invalid })
  const viewport = await evalValue(id, `(() => {
    const field = document.activeElement
    const text = document.getElementById(field.getAttribute('aria-describedby'))
    const body = field.closest('.fleet-editor-body')
    const rect = body.getBoundingClientRect()
    const visible = node => {
      if (!node) return false
      const box = node.getBoundingClientRect()
      return box.height > 0 && box.top >= rect.top - 1 && box.bottom <= rect.bottom + 1 &&
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }
    return { input:visible(field), error:visible(text), scrolled:body.scrollTop > 0, height:innerHeight }
  })()`)
  check(viewport?.height === 560 && viewport.input && viewport.error && viewport.scrolled, `the copied time is not visible: ${JSON.stringify(viewport)}`)
  await click(id, '.fleet-editor-actions button[type="submit"]')
  await waitFor(id, { expr: invalid })
  check((await readFleetDb(paths)).rows.length === before.rows.length, 'invalid duplicate created a schedule')
  const selected = '.fleet-dependency-list input[type="checkbox"]:checked'
  const dependency = await evalValue(id, `(() => {
    const field = document.querySelector('${selected}')
    if (!field) return null
    field.scrollIntoView({ block: 'center' })
    return { id: field.value, label: field.closest('label').textContent }
  })()`)
  check(dependency?.id === dependencyId && dependency.label.includes(dependencyId), 'hidden dependency cannot be identified')
  await click(id, selected)
  check(!await evalValue(id, `Boolean(document.querySelector('${selected}'))`), 'could not remove the hidden dependency')
  const future = planFutureOnce(Date.now())
  const changed = await evalValue(id, nativeInputValueExpression(input, future.input))
  check(changed?.ok && changed.value === future.input, 'could not correct the copied time')
  await click(id, '.fleet-editor-actions button[type="submit"]')
  await waitModalClosed(id, '.fleet-editor-modal')
  await filter(0)
  await waitFor(id, { selector: '.fleet-card[data-state="active"]' })
  const after = await readFleetDb(paths)
  const copy = after.rows.filter(row => row.deletedAt === null && row.state === 'active' && row.id !== dependencyId)
  check(after.rows.length === before.rows.length + 1 && copy.length === 1 &&
    copy[0].nextRunAt === epochFromLocalDateTime(future.input) && copy[0].draft.prompt === draft.prompt &&
    copy[0].draft.dependsOn?.length === 0 && after.runCount === 0, 'incorrect time, work or dependencies on the duplicate')
  await remove('completed')
  const paused = await host({ op: 'schedule.update', scheduleId: copy[0].id, revision: copy[0].revision,
    patch: { state: 'paused', trigger: expired.trigger }, clientRequestId: `pause-${suffix}` })
  check(paused?.schedule?.state === 'paused', 'could not prepare a paused plan with an elapsed trigger')
  await click(id, '.fleet-list-toolbar-end button')
  await waitFor(id, { selector: '.fleet-card[data-state="paused"]' })
  await click(id, '.fleet-card[data-state="paused"] .fleet-card-actions button', 1)
  await waitFor(id, { selector: '.fleet-card[data-state="completed"]' })
  const warning = '.fleet-panel .notice.warn'
  await waitFor(id, { selector: warning })
  check((await textOf(id, warning)).includes(copy[0].draft.name), 'completion warning does not identify the schedule')
  await remove('completed')
  await waitFor(id, { selector: warning, gone: true })
  await remove('active')
  const final = await readFleetDb(paths)
  check(final.runCount === 0 && final.rows.every(row => row.deletedAt !== null), 'expired copy cleanup failed')
  return { step: 'expired-copy', viewport, focusRestored: true, dependencyRemoved: true, correctedOnce: true,
    expiredResumeConfirmed: true, deletedNoticeCleared: true, runCount: final.runCount }
}

async function verifyManualRuns(record, suffix) {
  const { id, paths } = record
  const name = `Manual smoke ${suffix}`
  const prompt = `native composer complete fleet-ui-${suffix}`
  await createOnce(id, name, prompt, planFutureOnce(Date.now()), `${REPOSITORY}-missing-${suffix}`)
  const schedule = (await readFleetDb(paths)).rows.find((row) => row.draft.name === name)
  check(schedule?.state === 'active', 'missing the separate schedule for manual runs')
  const models = schedule.draft.models
  check(record.effectiveMode === 'smoke' && !record.config?.remoteHost && models.fallbacks.length === 0 &&
    record.providers?.some((provider) => provider.id === models.preferred.provider && provider.fixture === true),
    'manual runs require an isolated local smoke Provider with no fallbacks')
  const actions = `[data-schedule-id="${schedule.id}"] .fleet-card-actions`
  await click(id, `${actions} button[aria-expanded="false"]`)
  await waitFor(id, { selector: '.fleet-history-empty' })
  await click(id, `${actions} button.primary`)
  await waitFor(id, { selector: '.fleet-run[data-status="failed"]' })
  const denied = await readFleetDb(paths)
  const failed = denied.runs[0]
  check(denied.runCount === 1 && failed.schedule_id === schedule.id && failed.trigger === 'manual' &&
    failed.status === 'failed' && !failed.session_key && failed.error?.includes('workspace_missing'),
    `expected a manual workspace rejection before launch: ${JSON.stringify(denied.runs)}`)
  const alert = '.fleet-panel > .notice.bad[role="alert"]'
  await waitFor(id, { selector: alert })
  const message = await textOf(id, alert)
  check(message.includes(name) && message.includes(failed.error), `run notice did not report the failure: ${message}`)

  const other = `Other plan ${suffix}`
  await createOnce(id, other, 'Independent plan', planFutureOnce(Date.now()), REPOSITORY)
  const saved = (await readFleetDb(paths)).rows.find(row => row.draft.name === other)
  check(saved?.state === 'active' && saved.id !== schedule.id, 'missing the independent schedule')
  check((await textOf(id, alert)) === message, 'saving a different plan erased the manual run result')

  await click(id, `${actions} button`, 2)
  await waitFor(id, { selector: '.fleet-editor-modal' })
  await typeInto(id, WORKSPACE_INPUT, REPOSITORY)
  await click(id, '.fleet-editor-actions button[type="submit"]')
  await waitModalClosed(id, '.fleet-editor-modal')
  const corrected = await scheduleDb(paths, schedule.id)
  check(corrected.runCount === 1 && corrected.row?.draft.workspace.repository === REPOSITORY &&
    JSON.stringify(corrected.row.draft.models) === JSON.stringify(models), 'unexpected plan after workspace correction')
  await click(id, `${actions} button.primary`)
  const deadline = Date.now() + 60_000
  let db = await readFleetDb(paths)
  while (Date.now() < deadline && (!db.runs[1] || ['pending', 'starting', 'running'].includes(db.runs[1].status))) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    db = await readFleetDb(paths)
  }
  const done = db.runs[1]
  check(db.runCount === 2 && done.schedule_id === schedule.id && done.trigger === 'manual' && done.status === 'succeeded' &&
    done.session_key && done.execution_run_id, `manual execution did not complete: ${JSON.stringify(db.runs)}`)
  await click(id, '.fleet-list-toolbar-end button:not(:disabled)')
  const completed = '.fleet-run[data-status="succeeded"]'
  await waitFor(id, { selector: completed })
  const info = '.fleet-panel > .notice.info[role="status"]'
  await waitFor(id, { selector: info })
  const notice = await textOf(id, info)
  const status = await textOf(id, `${completed} .fleet-run-status`)
  check(status && notice.includes(name) && notice.includes(status),
    `manual notice disagrees with refreshed history: ${notice}`)
  await click(id, `${completed} .fleet-run-actions button`)
  await waitFor(id, { selector: '.fleet-session-item-text' })
  const reply = await textOf(id, '.fleet-session-item-text')
  check(reply.includes(`Visible reply: ${prompt}`) && !reply.includes('sk-ant-'), 'missing or unsafe assistant reply in Fleet')
  const inputs = (await readFile(join(paths.root, 'smoke-inputs.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  check(inputs.length === 1 && inputs[0].prompt === prompt && inputs[0].cwd === paths.workspace, 'expected exactly one smoke Provider dispatch in the test workspace')
  return { step: 'manual', scheduleId: schedule.id, failed: failed.id, succeeded: done.id, session: done.session_key,
    resultSurvivedSave: true, runCount: db.runCount }
}

async function main() {
  const keepInstance = process.argv.includes('--keep-instance')
  const suffix = randomBytes(4).toString('hex')
  const scheduleName = `Fleet smoke ${suffix}`
  const originalPrompt = `Smoke prompt ${suffix}`
  const editedPrompt = `Smoke prompt edited ${suffix}`
  const steps = []
  let id = null
  let paths = null
  let stopping = false

  const stopOwnInstance = async () => {
    if (!id || keepInstance) return null
    const stop = await runCli(['app', 'stop', id], { timeoutMs: 120_000 })
    check(stop.data?.cleanup?.status === 'stopped' || stop.data?.state === 'destroyed', `app stop did not confirm cleanup for ${id}`)
    return stop.data?.state ?? null
  }
  const onSignal = () => {
    if (stopping) return
    stopping = true
    void stopOwnInstance().catch(() => null).finally(() => { process.exit(130) })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let failure = null
  try {
    console.log(`Starting isolated smoke instance for "${scheduleName}"...`)
    const started = await runCli(['app', 'start', '--provider', 'smoke', '--home', 'empty', '--name', `fleet-smoke-${suffix}`], { timeoutMs: 600_000 })
    id = started.data?.id
    const record = started.data
    paths = assertIsolatedInstance(record)
    await ensureRegisteredWorkspace(paths)
    steps.push({ step: 'instance', instanceId: id, workspace: paths.workspace, homeDir: paths.homeDir, userDataDir: paths.userDataDir })

    const once = planFutureOnce(Date.now())
    const expectedAt = epochFromLocalDateTime(once.input)
    check(expectedAt > Date.now() + 60_000, 'planned once trigger is not in the future')

    // 1. Enter Fleet from the sidebar and create a future one-shot schedule.
    await openFleetPage(id)
    check((await textOf(id, '.fleet-page h1')).length > 0, 'fleet page header is missing')
    const availability = await evalValue(id, `(() => {
      const button = document.querySelector('.fleet-head-actions .btn.primary');
      const page = document.querySelector('.fleet-page');
      return {
        fleetPort: typeof window.scry?.fleet?.request === 'function',
        hasCreate: Boolean(button),
        createDisabled: Boolean(button?.disabled),
        pageText: (page?.innerText ?? '').slice(0, 400)
      };
    })()`)
    check(availability?.fleetPort === true, 'preload does not expose window.scry.fleet.request')
    check(availability?.hasCreate === true, `Fleet page has no create button: ${availability?.pageText ?? ''}`)
    check(availability?.createDisabled === false, `Fleet UI is unavailable: ${availability?.pageText ?? ''}`)

    await createOnce(id, scheduleName, originalPrompt, once, REPOSITORY)

    const liveAfterCreate = await readFleetDb(paths)
    check(liveAfterCreate.rows.filter((row) => row.draft?.name === scheduleName).length === 1, 'schedule.create did not write exactly one row')
    const created = liveAfterCreate.rows.find((row) => row.draft?.name === scheduleName)
    const scheduleId = created.id
    check(created.state === 'active', `created schedule state is ${created.state}`)
    check(created.revision === 1, `created schedule revision is ${created.revision}`)
    check(created.deletedAt === null, 'created schedule is unexpectedly deleted')
    check(created.nextRunAt === expectedAt, `next_run_at ${created.nextRunAt} != ${expectedAt}`)
    check(created.draft.trigger?.kind === 'once' && created.draft.trigger?.at === expectedAt, `unexpected trigger ${JSON.stringify(created.draft.trigger)}`)
    check(created.draft.prompt === originalPrompt, 'created prompt was not persisted')
    check(created.draft.workspace?.kind === 'git_repo' && created.draft.workspace?.repository === REPOSITORY, 'created workspace was not persisted')
    check(created.draft.models?.preferred?.model === 'smoke-model', 'created model was not persisted')
    check(liveAfterCreate.runCount === 0, 'a run row was created during schedule creation')
    const cardCreated = await readCard(id)
    check(cardCreated?.state === 'active' && cardCreated?.name === scheduleName, `card mismatch after create: ${JSON.stringify(cardCreated)}`)
    steps.push({ step: 'create', schedule: summarizeScheduleRow(created), runCount: liveAfterCreate.runCount })

    // 2. Pause through the card action; the next run time must clear.
    await click(id, '.fleet-card[data-state="active"] .fleet-card-actions button', 1)
    await waitFor(id, { selector: '.fleet-card[data-state="paused"]' })
    const afterPauseDb = await scheduleDb(paths, scheduleId)
    const paused = afterPauseDb.row
    check(paused?.state === 'paused' && paused.revision === 2, `pause did not persist: ${JSON.stringify(paused && summarizeScheduleRow(paused))}`)
    check(paused.nextRunAt === null, `paused schedule still has next_run_at ${paused.nextRunAt}`)
    check(paused.deletedAt === null && paused.draft.prompt === originalPrompt, 'pause changed draft fields or deleted the schedule')
    check(afterPauseDb.runCount === 0, 'a run row was created while pausing')
    steps.push({ step: 'pause', schedule: summarizeScheduleRow(paused), runCount: afterPauseDb.runCount })

    // 3. Edit the prompt while paused, then resume.
    await click(id, '.fleet-card[data-state="paused"] .fleet-card-actions button', 2)
    await waitFor(id, { selector: '.fleet-editor-modal' })
    const prefilledName = await evalValue(id, `document.querySelector('.fleet-editor-section:nth-of-type(1) input[type="text"]')?.value ?? ''`)
    check(prefilledName === scheduleName, `edit form did not prefill the name: ${prefilledName}`)
    await typeInto(id, '.fleet-editor-form textarea', editedPrompt)
    await click(id, '.fleet-editor-actions button[type="submit"]')
    await waitModalClosed(id, '.fleet-editor-modal')
    const afterEditDb = await scheduleDb(paths, scheduleId)
    const edited = afterEditDb.row
    check(edited?.state === 'paused' && edited.revision === 3, `edit did not persist while paused: ${JSON.stringify(edited && summarizeScheduleRow(edited))}`)
    check(edited.draft.prompt === editedPrompt, `edited prompt was not persisted: ${JSON.stringify(edited.draft.prompt)}`)
    check(edited.nextRunAt === null, `edit while paused set next_run_at ${edited.nextRunAt}`)
    check(afterEditDb.runCount === 0, 'a run row was created while editing')
    const cardEdited = await readCard(id)
    check(cardEdited?.state === 'paused' && cardEdited?.prompt?.includes(editedPrompt), `card did not show the edit: ${JSON.stringify(cardEdited)}`)
    steps.push({ step: 'edit', schedule: summarizeScheduleRow(edited), runCount: afterEditDb.runCount })

    await click(id, '.fleet-card[data-state="paused"] .fleet-card-actions button', 1)
    await waitFor(id, { selector: '.fleet-card[data-state="active"]' })
    const afterResumeDb = await scheduleDb(paths, scheduleId)
    const resumed = afterResumeDb.row
    check(resumed?.state === 'active' && resumed.revision === 4, `resume did not persist: ${JSON.stringify(resumed && summarizeScheduleRow(resumed))}`)
    check(resumed.nextRunAt === expectedAt, `resume next_run_at ${resumed.nextRunAt} != ${expectedAt}`)
    check(resumed.draft.prompt === editedPrompt, 'resume lost the edited prompt')
    check(afterResumeDb.runCount === 0, 'a run row was created while resuming')
    steps.push({ step: 'resume', schedule: summarizeScheduleRow(resumed), runCount: afterResumeDb.runCount })

    // 4. Restart the App and read the state back through the UI and SQLite.
    const restarted = await runCli(['app', 'restart', id], { timeoutMs: 180_000 })
    check(restarted.data?.id === id, `app restart returned a different instance: ${String(restarted.data?.id)}`)
    await openFleetPage(id)
    await waitFor(id, { selector: '.fleet-card[data-state="active"]', timeoutMs: 25_000 })
    const cardAfterRestart = await readCard(id)
    check(cardAfterRestart?.name === scheduleName && cardAfterRestart?.state === 'active', `card mismatch after restart: ${JSON.stringify(cardAfterRestart)}`)
    check(cardAfterRestart.prompt.includes(editedPrompt), 'edited prompt did not survive restart in the UI')
    const afterRestartDb = await scheduleDb(paths, scheduleId)
    const persisted = afterRestartDb.row
    check(persisted?.id === scheduleId && persisted.revision === 4 && persisted.state === 'active', `state did not survive restart: ${JSON.stringify(persisted && summarizeScheduleRow(persisted))}`)
    check(persisted.nextRunAt === expectedAt && persisted.draft.prompt === editedPrompt, 'next run or prompt changed across restart')
    check(afterRestartDb.runCount === 0, 'a run row appeared across restart')
    steps.push({ step: 'restart', schedule: summarizeScheduleRow(persisted), runCount: afterRestartDb.runCount })

    // 5. Delete through the confirm modal and verify the SQLite tombstone.
    await click(id, '.fleet-card[data-state="active"] .fleet-card-actions button[aria-label]')
    await waitFor(id, { selector: '.fleet-delete-modal' })
    check((await textOf(id, '.fleet-delete-body')).includes(scheduleName), 'delete confirmation does not name the schedule')
    await click(id, '.fleet-delete-foot button.danger')
    await waitFor(id, { selector: '.fleet-card', gone: true, timeoutMs: 25_000 })
    const afterDeleteDb = await scheduleDb(paths, scheduleId)
    const deleted = afterDeleteDb.row
    check(deleted === null || deleted.deletedAt !== null, 'deleted schedule row is still live in SQLite')
    if (deleted) {
      check(deleted.nextRunAt === null, `deleted schedule still has next_run_at ${deleted.nextRunAt}`)
      check(deleted.draft.prompt === editedPrompt, 'delete unexpectedly changed the stored draft')
    }
    check(afterDeleteDb.runCount === 0, 'a run row was created during the smoke')
    check(!(await evalValue(id, `Boolean(document.querySelector('.fleet-card'))`)), 'schedule card is still visible after delete')
    steps.push({ step: 'delete', row: deleted ? summarizeScheduleRow(deleted) : null, runCount: afterDeleteDb.runCount })

    if (process.argv.includes('--manual')) {
      const isolated = assertIsolatedInstance(restarted.data)
      check(isolated.root === paths.root, 'instance root changed after restart')
      // Electron exposes page emulation on its registered target even on
      // platforms without the browser-level window bounds methods.
      const copied = await withUiSession(repoRoot, id, async ({ cdp }) => {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1060, height: 560, mobile: false, deviceScaleFactor: 0 })
        try {
          return await verifyExpiredCopy(id, isolated, created.draft, suffix)
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride')
        }
      })
      steps.push(copied)
      steps.push(await verifyManualRuns(restarted.data, suffix))
    }

    const result = {
      ok: true,
      instanceId: id,
      scheduleId,
      workspace: paths.workspace,
      fleetDb: afterDeleteDb.dbPath,
      expectedOnceAt: expectedAt,
      onceInput: once.input,
      runCount: steps.at(-1).runCount,
      steps,
      keptInstance: keepInstance || undefined
    }
    console.log('FLEET_SCHEDULE_SMOKE_RESULT=' + JSON.stringify(result))
  } catch (error) {
    failure = error
    throw error
  } finally {
    if (id && !keepInstance) {
      try {
        const state = await stopOwnInstance()
        if (state) console.log(`Stopped own smoke instance ${id} (${state}).`)
      } catch (error) {
        if (!failure) throw new SmokeError(`cleanup failed for own instance ${id}: ${error.message}`)
        console.error(`cleanup failed for own instance ${id}: ${error.message}`)
      }
    } else if (id && keepInstance) {
      console.log(`Kept own smoke instance ${id} for inspection; stop it with: ./bin/scry-dev app stop ${id}`)
    }
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) {
  if (process.argv.includes('--help')) {
    console.log('Usage: node scripts/fleet-schedule-smoke.mjs [--manual] [--keep-instance]')
    console.log('Runs an isolated smoke-Provider Electron instance, drives the Fleet UI from the sidebar,')
    console.log('and checks fleet.sqlite side effects for create/pause/edit/resume/restart/delete.')
    console.log('--manual also checks an expired copy, a workspace rejection, a completed smoke run, history refresh and session readback.')
  } else {
    main().catch((error) => {
      console.error(`Fleet schedule smoke failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
  }
}
