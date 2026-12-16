#!/usr/bin/env node
// Repeatable hidden-Electron bench for two user-visible session behaviors:
//
//   switch   30 consecutive switches between content sessions. Each iteration types a
//            different unsent draft into the current session, then switches and requires
//            the target's previous draft restored, its latest turn visible, and an
//            editable composer. Reports per-switch milliseconds and the worst switch.
//   longterm Half a year of high-frequency history (default 180 days): one continuous
//            session with 8 turns/day and 6 sibling sessions/day with real content.
//            Measures the first open showing the latest turn, then scrolling back until
//            the earliest turn is visible.
//
// The App, daemon provider and history reader are the production build driven with the
// offline smoke provider. Fixtures live in a fresh /tmp userData; no user data, login
// material, or real provider is touched. Windows stay hidden (bootstrap requires
// scripts/hidden-electron-windows.cjs), sandbox and GPU stay enabled.
//
// Usage (timing wrapper from the performance skill):
//   node .agents/skills/scry-performance-climb/scripts/timing-run.mjs session-switch-draft -- \
//     node scripts/session-switch-draft-bench.mjs --scenario switch
//   node .agents/skills/scry-performance-climb/scripts/timing-run.mjs session-history-longterm -- \
//     node scripts/session-switch-draft-bench.mjs --scenario longterm
//
// FAST_SWITCH=1 switches immediately after typing and checks restored text in the UI.
// The default also waits for and verifies the persisted draft on disk.
// Options: --iterations 30  --days 180  --turns-per-day 8  --sessions-per-day 6
//          --out <path relative to cwd>  --no-cleanup (keep the fixture; process cleanup still runs)
// Exit code 0 only when every functional assertion passed. The JSON report is written
// before the exit code is decided, so a failed run still leaves its evidence.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { inspectOwnedApp, stopOwnedApp } from './owned-app-processes.mjs'
import { assertDaemonSocketFits, benchAppEnv, benchTempBase } from './session-open-bench-mode.mjs'
import { daemonFailureEvidence, daemonTree, stopBenchDaemon } from './session-open-bench-daemon.mjs'
import { connect, freePort, startupProbe, writeSessionFixture } from './session-open-fixture.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const hash = value => createHash('sha256').update(value).digest('hex')
const nowIso = () => new Date().toISOString()

function parseArguments(argv) {
  const options = { scenario: 'switch', iterations: 30, days: 180, turnsPerDay: 8, sessionsPerDay: 6, out: null, cleanup: true }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${arg}`)
      index += 1
      return next
    }
    if (arg === '--scenario') options.scenario = value()
    else if (arg === '--iterations') options.iterations = Number(value())
    else if (arg === '--days') options.days = Number(value())
    else if (arg === '--turns-per-day') options.turnsPerDay = Number(value())
    else if (arg === '--sessions-per-day') options.sessionsPerDay = Number(value())
    else if (arg === '--out') options.out = value()
    else if (arg === '--no-cleanup') options.cleanup = false
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!['switch', 'longterm', 'both'].includes(options.scenario)) throw new Error(`Unknown scenario: ${options.scenario}`)
  for (const key of ['iterations', 'days', 'turnsPerDay', 'sessionsPerDay']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 1) throw new Error(`--${key} must be a positive integer`)
  }
  return options
}

const options = parseArguments(process.argv.slice(2))

const artifactDigest = () => {
  const artifactDir = join(root, 'out')
  assert.ok(existsSync(join(artifactDir, 'main/index.js')), 'out/main/index.js is missing: run `npm run build` before this bench')
  const digest = createHash('sha256')
  for (const path of readdirSync(artifactDir, { recursive: true }).sort()) {
    const absolute = join(artifactDir, path)
    if (!statSync(absolute).isFile()) continue
    digest.update(`${path}\0${hash(readFileSync(absolute))}\n`)
  }
  return digest.digest('hex')
}

// Archive layout copied from session-open-fixture.mjs (trace-archives-v2, version 3),
// so the App reads these turns through its real history reader, not a test-only path.
function writeArchive(userData, cwd, sessionId, turns, providerId = 'codex') {
  const archiveDir = join(userData, 'trace-archives-v2', providerId, `cwd-${hash(cwd)}`)
  mkdirSync(archiveDir, { recursive: true })
  writeFileSync(join(archiveDir, `sid-${hash(sessionId)}.json`), JSON.stringify({
    version: 3, cwd, sessionId, providerId, runtimeProvider: 'codex_cli', turns
  }))
}

function contentTurns(sessionId, turnCount, startTs, sectionCount = 1) {
  return Array.from({ length: turnCount }, (_, index) => {
    const body = Array.from({ length: sectionCount }, (_, line) =>
      `### Entry ${line}\n\nA **real** history paragraph for ${sessionId} turn ${index}.\n\n- recorded line one\n- recorded line two\n\n\`\`\`ts\nconst value${line} = ${index}\n\`\`\`\n`).join('\n')
    const runId = `${sessionId}-turn-${index}`
    return {
      runId, userText: `${sessionId} question ${index}`, done: true, agentProfileId: null,
      ts: startTs + index * (sessionId === "lt-half-year" ? 86_400_000 / options.turnsPerDay : 60_000),
      items: [{ id: `${sessionId}-text-${index}`, runId, ts: new Date(startTs + index * (sessionId === "lt-half-year" ? 86_400_000 / options.turnsPerDay : 60_000)).toISOString(),
        kind: 'model', stage: 'text', text: `${body}\nEND ${sessionId} ${index}` }]
    }
  })
}

function catalogRow(cwd, sessionId, turns) {
  const latest = turns.at(-1)
  return {
    sessionId, externalSessionId: sessionId, runId: latest.runId,
    providerId: 'codex', runtimeProvider: 'codex_cli', cwd, preview: sessionId, ts: latest.ts
  }
}

function addSessions(userData, cwd, sessions, baseTs) {
  const catalogFile = join(userData, 'app-sessions.json')
  const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'))
  for (const { sessionId, turnCount, sectionCount = 1, startTs = baseTs } of sessions) {
    const turns = contentTurns(sessionId, turnCount, startTs, sectionCount)
    writeArchive(userData, cwd, sessionId, turns)
    catalog.push(catalogRow(cwd, sessionId, turns))
  }
  writeFileSync(catalogFile, JSON.stringify(catalog))
  writeFileSync(join(userData, 'projects.json'), JSON.stringify([{ cwd, lastOpenedAt: Date.now() }]))
}

// Self-contained in the renderer: armed before the native click, resolved after two
// consecutive animation frames where the target session is active, readable and writable.
function probeSwitch(params) {
  const { sessionId, latestIndex, expectedDraft, endText, timeoutMs } = params
  return new Promise(resolve => {
    let frame
    let settled = false
    let watchdog
    const targetButton = () =>
      Array.from(document.querySelectorAll('button.sb-sess')).find(button => button.textContent.includes(sessionId))
    const finish = value => {
      if (settled) return
      settled = true
      cancelAnimationFrame(frame)
      clearTimeout(watchdog)
      document.removeEventListener('click', onClick, true)
      resolve(value)
    }
    const onClick = event => {
      const button = event.target && event.target.closest ? event.target.closest('button.sb-sess') : null
      if (!button || !button.textContent.includes(sessionId)) return
      document.removeEventListener('click', onClick, true)
      const clickAt = event.timeStamp
      const deadline = performance.now() + timeoutMs
      let stable = 0
      const check = () => {
        const scroller = document.querySelector('.chat-transcript')
        const last = document.querySelector(`[data-run-id="${sessionId}-turn-${latestIndex}"]`)
        const input = document.querySelector('textarea')
        let visible = false
        if (last && scroller) {
          const rect = last.getBoundingClientRect()
          const viewport = scroller.getBoundingClientRect()
          visible = rect.bottom >= viewport.top && rect.top <= viewport.bottom
        }
        const textOk = Boolean(last && last.textContent.includes(endText))
        const writable = Boolean(input && !input.disabled && !input.readOnly)
        const draftValue = input ? input.value : null
        const draftMatches = Boolean(input) && draftValue === expectedDraft
        const activeButton = targetButton()
        const activeOk = Boolean(activeButton && activeButton.classList.contains('active'))
        const idle = Boolean(scroller) && scroller.getAttribute('aria-busy') !== 'true'
        if (textOk && visible && writable && draftMatches && activeOk && idle) stable += 1
        else stable = 0
        const elapsedMs = performance.now() - clickAt
        if (stable >= 2) {
          finish({ ok: true, clickAt, readyAt: performance.now(), switchMs: elapsedMs, draftValue,
            draftMatches, latestVisible: visible, writable, active: activeOk, latestText: last.textContent.slice(-160) })
        } else if (performance.now() > deadline) {
          finish({ ok: false, timeout: true, clickAt, elapsedMs, draftValue, draftMatches, latestVisible: visible,
            latestText: last ? last.textContent.slice(-160) : null, textOk, writable, active: activeOk, idle,
            activeSession: targetButton() ? targetButton().textContent.slice(0, 120) : null,
            busy: scroller ? scroller.getAttribute('aria-busy') : null })
        } else frame = requestAnimationFrame(check)
      }
      frame = requestAnimationFrame(check)
    }
    document.addEventListener('click', onClick, true)
    watchdog = setTimeout(() => finish({ ok: false, timeout: true, reason: 'click-not-observed', elapsedMs: timeoutMs }), timeoutMs + 1000)
  })
}

const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)]

async function launch({ temp, userData, home, bootstrap, readyExpression, readyTimeoutMs, logSink }) {
  const port = await freePort()
  const startedAt = performance.now()
  const child = spawn(electron, [bootstrap, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`,
    '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], {
    env: { ...process.env, ...benchAppEnv('daemon', home) },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => logSink(String(chunk)))
  child.stderr.on('data', chunk => logSink(String(chunk)))
  const cdp = await connect(port)
  await cdp.send('Runtime.enable')
  const evaluate = async expression => {
    const response = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    return response.result.value
  }
  const wait = async (expression, timeoutMs = 5000) => evaluate(`(async () => {
    const deadline = performance.now() + ${timeoutMs}
    while (!(${expression})) {
      if (performance.now() > deadline) throw new Error('UI condition timed out: ' + ${JSON.stringify(expression)} + '\\n' + JSON.stringify({
        url: location.href,
        sessions: document.querySelectorAll('button.sb-sess').length,
        busy: document.querySelector('.chat-transcript')?.getAttribute('aria-busy'),
        turns: document.querySelectorAll('.transcript-turn').length,
        textarea: Boolean(document.querySelector('textarea')),
        body: document.body.innerText.slice(-1200)
      }))
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })()`)
  const click = async selectorExpression => {
    const point = await evaluate(`(() => {
      const element = ${selectorExpression}
      if (!element) throw new Error('Native click target missing')
      element.scrollIntoView({ block: 'center' })
      const rect = element.getBoundingClientRect()
      const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      if (!element.contains(document.elementFromPoint(point.x, point.y))) throw new Error('Native click target obscured')
      return point
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }
  const switchTo = async ({ sessionId, latestIndex, expectedDraft, timeoutMs = 20_000 }) => {
    const endText = `END ${sessionId} ${latestIndex}`
    await evaluate(`void (window.__switchProbe = (${probeSwitch.toString()})(${JSON.stringify({ sessionId, latestIndex, expectedDraft, endText, timeoutMs })}))`)
    await click(`Array.from(document.querySelectorAll('button.sb-sess')).find(button => button.textContent.includes(${JSON.stringify(sessionId)}))`)
    const result = await evaluate('window.__switchProbe')
    if (result.timeout) throw new Error(`switch to ${sessionId} timed out: ${JSON.stringify(result)}`)
    assert.equal(result.draftMatches, true, `draft was not restored for ${sessionId}: ${JSON.stringify(result)}`)
    assert.equal(result.latestVisible, true, `latest turn not visible for ${sessionId}: ${JSON.stringify(result)}`)
    assert.equal(result.writable, true, `composer not writable for ${sessionId}: ${JSON.stringify(result)}`)
    assert.ok(result.latestText.length > 80, `rendered latest turn has no content: ${JSON.stringify(result)}`)
    assert.equal(result.active, true, `target session not active after click: ${JSON.stringify(result)}`)
    return { ...result, endText }
  }
  const draftRows = () => evaluate(`(() => {
    try {
      const rows = JSON.parse(localStorage.getItem('scry.composer-drafts.v1') || '[]')
      return rows.filter(row => Array.isArray(row) && row[1] && typeof row[1].input === 'string').map(row => row[1].input)
    } catch { return [] }
  })()`)
  const waitDraftPersisted = async draft => {
    const persisted = await evaluate(`(async () => {
      const draft = ${JSON.stringify(draft)}
      const deadline = performance.now() + 5000
      while (performance.now() < deadline) {
        try {
          const rows = JSON.parse(localStorage.getItem('scry.composer-drafts.v1') || '[]')
          if (rows.some(row => Array.isArray(row) && row[1] && row[1].input === draft)) return true
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      return false
    })()`)
    assert.equal(persisted, true, `unsent draft never reached the real composer-draft store: ${draft}`)
  }
  const typeDraft = async draft => {
    await click(`document.querySelector('textarea')`)
    const focused = await evaluate(`(() => { const input = document.querySelector('textarea'); input.focus(); input.select(); return document.activeElement === input })()`)
    assert.equal(focused, true, 'composer did not take focus for native input')
    await cdp.send('Input.insertText', { text: draft })
    await wait(`document.querySelector('textarea').value === ${JSON.stringify(draft)}`)
    if (!process.env.FAST_SWITCH) await waitDraftPersisted(draft)
  }
  await wait(readyExpression, readyTimeoutMs)
  const readyMs = performance.now() - startedAt
  return { child, cdp, evaluate, wait, click, switchTo, draftRows, typeDraft, waitDraftPersisted, readyMs, port }
}

function residualProcesses(userData) {
  try {
    const output = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    return output.split('\n').filter(line => line.includes(userData) && !line.includes('session-switch-draft-bench.mjs'))
      .map(line => line.trim().slice(0, 300))
  } catch (error) {
    return [`process scan unavailable: ${String(error)}`]
  }
}

async function cleanupRun({ child, userData, temp, keepTemp }) {
  const evidence = { app: null, daemon: null, residual: [], temp: null }
  let tree = []
  try { tree = daemonTree(userData) } catch (error) { evidence.daemonTreeScan = String(error) }
  try {
    evidence.app = await stopOwnedApp(child, { exclude: tree.map(row => row.pid) })
  } catch (error) {
    evidence.app = { error: String(error), inspect: inspectOwnedApp(child) }
  }
  try {
    evidence.daemon = tree.length ? await stopBenchDaemon(userData, tree) : daemonFailureEvidence(userData)
  } catch (error) {
    evidence.daemon = { error: String(error), inspect: daemonFailureEvidence(userData) }
  }
  evidence.residual = residualProcesses(userData)
  const clean = !evidence.residual.length && !evidence.app?.error && !evidence.daemon?.error
  if (clean && !keepTemp) {
    rmSync(temp, { recursive: true, force: true })
    evidence.temp = 'removed'
  } else {
    evidence.temp = `kept: ${temp}`
  }
  return evidence
}

function captureLogs() {
  const traces = []
  const text = []
  return {
    traces,
    text,
    sink: chunk => {
      text.push(chunk)
      if (text.length > 400) text.splice(0, text.length - 400)
      for (const line of chunk.split('\n')) {
        if (!line.includes('[scry:perf]')) continue
        try { traces.push(JSON.parse(line.slice(line.indexOf('{')))) } catch {}
      }
    }
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2))
}

function environmentReport() {
  return {
    baselineHint: '79ff69753',
    platform: `${process.platform}/${process.arch}`,
    node: process.version,
    electron: JSON.parse(readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')).version,
    env: { loadavg: loadavg(), cores: cpus().length }
  }
}

async function runSwitchScenario({ reportPath }) {
  const temp = realpathSync(mkdtempSync(join(benchTempBase('daemon', '/tmp'), 'scry-switch-')))
  const { userData, home, cwd, bootstrap } = writeSessionFixture(root, temp, 24, 2)
  const sessionIds = ['open-bench-a', 'open-bench-b', 'draft-session-c']
  addSessions(userData, cwd, [{ sessionId: sessionIds[2], turnCount: 24, sectionCount: 2, startTs: Date.now() }])
  assertDaemonSocketFits(userData)
  const logs = captureLogs()
  const artifactBefore = artifactDigest()
  let launched
  const failures = []
  try {
    launched = await launch({ temp, userData, home, bootstrap, logSink: logs.sink,
      readyExpression: `window.scry && document.querySelectorAll('button.sb-sess').length >= ${sessionIds.length} && document.querySelector('textarea')`,
      readyTimeoutMs: 60_000 })
    const { evaluate, switchTo, typeDraft } = launched
    const renderedSessions = await evaluate('Array.from(document.querySelectorAll("button.sb-sess")).map(button => button.textContent.slice(0, 80))')
    const provider = await evaluate('window.scry.detectFast().then(items => items.map(item => ({ id: item.id, name: item.name })))')
    assert.deepEqual(provider, [{ id: 'codex', name: 'codex Smoke Fixture' }], 'refusing to measure without the offline smoke provider')
    const latestIndex = 23
    const warmup = await switchTo({ sessionId: sessionIds[0], latestIndex, expectedDraft: '' })
    const drafts = new Map()
    const samples = []
    let current = sessionIds[0]
    for (let iteration = 0; iteration < options.iterations; iteration += 1) {
      const target = sessionIds[(iteration + 1) % sessionIds.length]
      const draft = `unsent draft ${current} #${iteration} token ${hash(`${current}:${iteration}:${target}`).slice(0, 10)}`
      await typeDraft(draft)
      drafts.set(current, draft)
      const expected = drafts.get(target) ?? ''
      const sample = await switchTo({ sessionId: target, latestIndex, expectedDraft: expected })
      const persisted = expected === '' ? null : (await launched.draftRows()).includes(expected)
      if (!process.env.FAST_SWITCH && expected !== '' && !persisted) failures.push({ iteration, reason: 'draft missing from persistent store', target, expected })
      samples.push({ iteration, from: current, to: target, typedDraft: draft, expectedDraft: expected,
        draftRestored: sample.draftMatches, latestVisible: sample.latestVisible, writable: sample.writable,
        active: sample.active, switchMs: sample.switchMs, draftPersisted: persisted,
        latestText: sample.latestText })
      current = target
    }
    for (const draft of drafts.values()) await launched.waitDraftPersisted(draft)
    assert.equal(new Set(samples.map(sample => sample.typedDraft)).size, options.iterations, 'every iteration must type a different unsent draft')
    const switchMs = samples.map(sample => sample.switchMs)
    const worst = samples.reduce((a, b) => (b.switchMs > a.switchMs ? b : a))
    return { report: {
      scenario: 'switch', kind: 'session-switch-draft', generatedAt: nowIso(),
      ...environmentReport(), artifactSha256: artifactBefore, userData,
      fixture: 'trace-archives-v2 version 3 with real turn content; offline codex smoke provider',
      sessions: sessionIds, turnsPerSession: 24, sectionsPerTurn: 2,
      startupReadyMs: launched.readyMs, renderedSessions, provider,
      warmup: { sessionId: sessionIds[0], switchMs: warmup.switchMs, draftRestored: warmup.draftMatches },
      iterations: options.iterations, samples, traces: logs.traces,
      summary: {
        completed: samples.length, failures,
        allDraftsRestored: samples.every(sample => sample.draftRestored),
        allLatestVisible: samples.every(sample => sample.latestVisible),
        allWritable: samples.every(sample => sample.writable),
        allActive: samples.every(sample => sample.active),
        minMs: Math.min(...switchMs), p50Ms: percentile(switchMs, 0.5), p95Ms: percentile(switchMs, 0.95),
        maxMs: worst.switchMs, worst: { iteration: worst.iteration, from: worst.from, to: worst.to, switchMs: worst.switchMs },
        loadSessionTraces: logs.traces.filter(trace => trace.name === 'ipc.agent:loadSession').length
      },
      cleanup: null
    }, launched, userData, temp, artifactBefore, failures }
  } catch (error) {
    writeJson(reportPath, { scenario: 'switch', generatedAt: nowIso(), artifactSha256: artifactBefore,
      failure: String(error).slice(0, 8000), startup: startupProbe, app: inspectOwnedApp(launched?.child ?? null),
      appLogTail: logs.text.join('').slice(-6000) })
    console.error('SCRY_SWITCH_BENCH_FAILURE', String(error).slice(0, 4000))
    throw error
  } finally {
    try { launched?.cdp.close() } catch {}
    if (launched) {
      const cleanup = await cleanupRun({ child: launched.child, userData, temp, keepTemp: !options.cleanup })
      launched.cleanup = cleanup
      if (failures.length === 0) assert.equal(cleanup.residual.length, 0, `App/daemon processes survived: ${JSON.stringify(cleanup.residual)}`)
    } else {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}

async function runLongtermScenario({ reportPath }) {
  const temp = realpathSync(mkdtempSync(join(benchTempBase('daemon', '/tmp'), 'scry-longterm-')))
  const { userData, home, cwd, bootstrap } = writeSessionFixture(root, temp, 4, 1)
  const longSessionId = 'lt-half-year'
  const longTurns = options.days * options.turnsPerDay
  const longStart = Date.now() - options.days * 24 * 60 * 60 * 1000
  const longSession = contentTurns(longSessionId, longTurns, longStart, 1)
  writeArchive(userData, cwd, longSessionId, longSession)
  const catalogFile = join(userData, 'app-sessions.json')
  const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'))
  catalog.push(catalogRow(cwd, longSessionId, longSession))
  const siblingCount = options.days * options.sessionsPerDay
  for (let index = 0; index < siblingCount; index += 1) {
    const sessionId = `hist-${String(index).padStart(4, '0')}`
    const turns = contentTurns(sessionId, 2, longStart + index * 86_400_000 / options.sessionsPerDay, 1)
    writeArchive(userData, cwd, sessionId, turns)
    catalog.push(catalogRow(cwd, sessionId, turns))
  }
  writeFileSync(catalogFile, JSON.stringify(catalog))
  writeFileSync(join(userData, 'projects.json'), JSON.stringify([{ cwd, lastOpenedAt: Date.now() }]))
  assertDaemonSocketFits(userData)
  const logs = captureLogs()
  const artifactBefore = artifactDigest()
  let launched
  const failures = []
  try {
    launched = await launch({ temp, userData, home, bootstrap, logSink: logs.sink,
      readyExpression: `window.scry && Array.from(document.querySelectorAll('button.sb-sess')).some(button => button.textContent.includes(${JSON.stringify(longSessionId)})) && document.querySelector('textarea')`,
      readyTimeoutMs: 12000 })
    const { evaluate, switchTo } = launched
    const sidebarRows = await evaluate('document.querySelectorAll("button.sb-sess").length')
    assert.ok(sidebarRows > 0, 'sidebar rendered no sessions')
    const latestIndex = longTurns - 1
    const firstOpen = await switchTo({ sessionId: longSessionId, latestIndex, expectedDraft: '', timeoutMs: 8000 })
    const firstOpenState = await evaluate(`(() => {
      const scroller = document.querySelector('.chat-transcript')
      return { mountedTurns: document.querySelectorAll('.transcript-turn:not([data-virtualized])').length,
        totalTurns: document.querySelectorAll('.transcript-turn').length,
        autoload: scroller.getAttribute('data-history-autoload') }
    })()`)
    const history = await evaluate(`window.scry.loadSession(${JSON.stringify({ providerId: 'codex', cwd, externalSessionId: longSessionId })})`)
    assert.equal(history.totalTurns, longTurns, 'fixture must expose every seeded turn through the real history reader')
    assert.equal(history.hasOlder, true, 'first page must have older history')
    assert.equal(history.turns.length, firstOpenState.totalTurns, 'first page must be the mounted initial page')
    assert.equal(firstOpen.latestVisible, true, 'first open must show the latest turn')
    const toEarliest = await evaluate(`(async () => {
      const sessionId = ${JSON.stringify(longSessionId)}
      const scroller = document.querySelector('.chat-transcript')
      const first = () => document.querySelector('[data-run-id="' + sessionId + '-turn-0"]')
      const isVisible = node => {
        if (!node) return false
        const rect = node.getBoundingClientRect()
        const viewport = scroller.getBoundingClientRect()
        return rect.bottom >= viewport.top && rect.top <= viewport.bottom
      }
      const totalDeadline = performance.now() + 600_000
      const started = performance.now()
      const pageMs = []
      let failure = null
      while (!(first() && isVisible(first()))) {
        if (performance.now() > totalDeadline) { failure = 'total-timeout'; break }
        const before = scroller.querySelectorAll('.transcript-turn').length
        const loadStarted = performance.now()
        scroller.scrollTop = 0
        if (scroller.getAttribute('data-history-autoload') !== 'scroll') {
          const more = document.querySelector('.history-window-more')
          if (more && !more.disabled) more.click()
        }
        const progress = await new Promise(resolve => {
          const deadline = performance.now() + 60_000
          const nudge = setInterval(() => { scroller.scrollTop = 0 }, 500)
          const tick = () => {
            if (first() && isVisible(first())) { clearInterval(nudge); return resolve('found') }
            if (scroller.querySelectorAll('.transcript-turn').length > before) { clearInterval(nudge); return resolve('page') }
            if (performance.now() > deadline) { clearInterval(nudge); return resolve('timeout') }
            requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        })
        pageMs.push(Math.round(performance.now() - loadStarted))
        if (progress === 'timeout') { failure = 'page-timeout'; break }
      }
      scroller.scrollTop = 0
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const node = first()
      return { scrolledBackMs: Math.round(performance.now() - started), pages: pageMs.length, pageMs, failure,
        earliestVisible: isVisible(node), earliestText: node ? node.textContent.slice(-160) : null,
        mountedTurns: scroller.querySelectorAll('.transcript-turn').length }
    })()`)
    if (toEarliest.mountedTurns !== longTurns) failures.push({ reason: 'history count mismatch', expected: longTurns, actual: toEarliest.mountedTurns })
    if (!toEarliest.earliestVisible) failures.push({ reason: 'earliest turn not visible', toEarliest })
    if (!toEarliest.earliestText || !toEarliest.earliestText.includes(`END ${longSessionId} 0`)) failures.push({ reason: 'earliest turn content mismatch', toEarliest })
    if (toEarliest.failure) failures.push({ reason: 'scrolling back stopped before the earliest turn', failure: toEarliest.failure, pages: toEarliest.pages })
    const pageMs = toEarliest.pageMs ?? []
    return { report: {
      scenario: 'longterm', kind: 'session-history-longterm', generatedAt: nowIso(),
      ...environmentReport(), artifactSha256: artifactBefore, userData,
      fixture: { days: options.days, turnsPerDay: options.turnsPerDay, sessionsPerDay: options.sessionsPerDay,
        longSessionTurns: longTurns, siblingSessions: siblingCount,
        realContent: 'every turn carries a markdown body and END sentinel' },
      startupReadyMs: launched.readyMs, sidebarRows,
      firstOpen: { latestVisible: firstOpen.latestVisible, latestVisibleMs: firstOpen.switchMs,
        mountedTurns: firstOpenState.mountedTurns, totalTurns: firstOpenState.totalTurns,
        autoload: firstOpenState.autoload, historyTotalTurns: history.totalTurns,
        historyPageTurns: history.turns.length, historyHasOlder: history.hasOlder },
      toEarliest, traces: logs.traces,
      summary: { failures, firstOpenLatestVisible: firstOpen.latestVisible,
        earliestReachable: Boolean(toEarliest.earliestVisible), pagesLoaded: toEarliest.pages,
        scrolledBackMs: toEarliest.scrolledBackMs,
        worstPageMs: pageMs.length ? Math.max(...pageMs) : null,
        medianPageMs: pageMs.length ? percentile(pageMs, 0.5) : null,
        loadSessionTraces: logs.traces.filter(trace => trace.name === 'ipc.agent:loadSession').length },
      cleanup: null
    }, launched, userData, temp, artifactBefore, failures }
  } catch (error) {
    writeJson(reportPath, { scenario: 'longterm', generatedAt: nowIso(), artifactSha256: artifactBefore,
      failure: String(error).slice(0, 8000), startup: startupProbe, app: inspectOwnedApp(launched?.child ?? null),
      appLogTail: logs.text.join('').slice(-6000) })
    console.error('SCRY_LONGTERM_BENCH_FAILURE', String(error).slice(0, 4000))
    throw error
  } finally {
    try { launched?.cdp.close() } catch {}
    if (launched) {
      const cleanup = await cleanupRun({ child: launched.child, userData, temp, keepTemp: !options.cleanup })
      launched.cleanup = cleanup
      if (failures.length === 0) assert.equal(cleanup.residual.length, 0, `App/daemon processes survived: ${JSON.stringify(cleanup.residual)}`)
    } else {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}

const outputFor = scenario => options.out
  ? join(process.cwd(), options.out.replace(/\.json$/, '') + (options.scenario === 'both' ? `-${scenario}` : '') + '.json')
  : join(process.cwd(), 'bench-evidence', `session-${scenario === 'switch' ? 'switch-draft' : 'history-longterm'}-${Date.now()}.json`)

const scenarios = options.scenario === 'both' ? ['switch', 'longterm'] : [options.scenario]
let exitCode = 0
for (const scenario of scenarios) {
  const reportPath = outputFor(scenario)
  let outcome
  try {
    outcome = scenario === 'switch' ? await runSwitchScenario({ reportPath }) : await runLongtermScenario({ reportPath })
    const report = outcome.report
    report.cleanup = outcome.launched?.cleanup ?? null
    report.artifactUnchanged = artifactDigest() === outcome.artifactBefore
    writeJson(reportPath, report)
    const summary = report.summary
    console.log(`SCRY_BENCH_RESULT=${JSON.stringify({ scenario, reportPath, artifactUnchanged: report.artifactUnchanged,
      ...(scenario === 'switch'
        ? { completed: summary.completed, maxMs: summary.maxMs, p50Ms: summary.p50Ms, p95Ms: summary.p95Ms, worst: summary.worst, failures: summary.failures.length }
        : { firstOpenLatestVisible: summary.firstOpenLatestVisible, pagesLoaded: summary.pagesLoaded, scrolledBackMs: summary.scrolledBackMs, worstPageMs: summary.worstPageMs, failures: summary.failures.length }) })}`)
    if (!report.artifactUnchanged) { console.error('out/ changed during measurement'); exitCode = 1 }
    if (summary.failures.length) { console.error(`${scenario}: ${summary.failures.length} functional failures`); exitCode = 1 }
  } catch (error) {
    console.error(`${scenario} failed:`, error)
    exitCode = 1
    if (outcome?.launched?.cleanup) {
      try { writeJson(reportPath, { scenario, failure: String(error).slice(0, 8000), cleanup: outcome.launched.cleanup }) } catch {}
    }
  }
}
process.exitCode = exitCode
