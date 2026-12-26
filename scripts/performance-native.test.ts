import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { report, workCounters } from './performance-native-report-fixture'
import { assertSameNativeArtifact, compareNative, composerModes, exportNativeCounters, nativeBuildArtifacts, nativeCounterMetrics, nativeDiagnosticRecords, nativeHarnessFiles, nativeInitialPageTurns, nativeOlderPageTurns, nativeDefaultOlderPageTurns, nativeWorkloads, validateNative } from './performance-native.mjs'
import { combineNativeShards } from './performance-native-run.mjs'
import { writeSessionFixture } from './session-open-fixture.mjs'
import { DEFAULT_LOAD_SESSION_TURNS } from '../src/main/bootstrap/history-archive'
import { OLDER_PAGE_LIMIT } from '../src/renderer/history-older-batch'
import { HISTORY_PAGE_BUDGET } from '../src/shared/session-history'
import { readDaemonArchivedRunTrace } from '../src/main/daemon-subscribe-parse'
import { createDesktopHostReader, parseDesktopHostRead } from '../src/main/remote/desktop-host-reader'
import { upsertTraceArchiveTurn } from '../src/main/transcript-archive'
const root = new URL('..', import.meta.url).pathname

it('recovers a settled default-profile run after the native benchmark opens seeded history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'scry-native-archive-test-'))
  try {
    const { cwd, sessions, userData } = writeSessionFixture(root, directory, ...nativeWorkloads.markdown)
    const externalSessionId = sessions[1]
    const context = { cwd, providerId: 'codex', externalSessionId }
    const runId = 'retry-native-composer'
    const text = 'Reply persisted after the run left the live registry'
    const item = { id: 'reply', runId, ts: '2026-11-21T12:00:00.000Z', kind: 'model' as const, stage: 'text', text }
    expect(upsertTraceArchiveTurn({ cwd, sessionId: externalSessionId, providerId: 'codex', userDataDir: userData,
      turn: { runId, agentProfileId: null, userText: 'composer prompt', items: [item], ts: Date.parse(item.ts), done: true } })).toBe(true)
    const readDesktop = createDesktopHostReader({
      userDataDir: userData, hostId: () => 'native-fixture',
      authorizeWorkspace: path => { expect(path).toBe(cwd); return cwd },
      getRun: () => null
    })
    const read = (request: Record<string, unknown>) => readDesktop(parseDesktopHostRead(request.query)).then(desktop => ({ desktop }))
    await expect(readDaemonArchivedRunTrace(read, { context, runId })).resolves.toMatchObject({
      runId, externalSessionId, items: [{ id: item.id, text }], done: true
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('native output timing provenance', () => {
  it('fails a receipt regression even when a renderer snapshot arrived earlier on the candidate', () => {
    const baseline = report()
    const candidate = structuredClone(baseline)
    for (const sample of candidate.results.short.composerSamples.filter(sample => sample.mode === 'complete')) {
      sample.sendToOutputReceiptMs = 8
      sample.sendToTraceOutputReceiptMs = 400
    }

    const comparison = compareNative(baseline, candidate)
    expect(comparison.rows).toContainEqual({
      scenario: 'short.button.complete', metric: 'sendToTraceOutputReceiptMs.3RunMedian',
      baseline: 10, candidate: 400, ceiling: 260, status: 'regressed'
    })
    expect(comparison.passed).toBe(false)
  })

  it('rejects a renderer-only timing instead of comparing it with a trace receipt', () => {
    const candidate = report()
    candidate.results.short.composerSamples.find(sample => sample.mode === 'complete')!.sendToTraceOutputReceiptMs = undefined
    expect(() => compareNative(report(), candidate)).toThrow('missing button sendToTraceOutputReceiptMs')
  })
})

const completeRuns = (value: ReturnType<typeof report>) => value.results.short.lifecycleSamples.filter(sample => !sample.stopped)

describe('same-artifact diagnostic identity', () => {
  it('accepts a complete repeated artifact and leaves the primary comparison unchanged', () => {
    const first = report()
    const repeated = structuredClone(first)
    for (const sample of completeRuns(first)) sample.startToTerminalMs = 400
    expect(() => assertSameNativeArtifact(first, repeated)).not.toThrow()
    expect(compareNative(first, repeated).passed).toBe(true)
    expect(compareNative(repeated, first).passed).toBe(false)
    expect(completeRuns(first).map(sample => sample.startToTerminalMs)).toEqual([400, 400, 400])
  })

  it('keeps the documented 250 ms allowance on the run median and no more', () => {
    const baseline = report()
    const candidate = structuredClone(baseline)
    // Fixture runs take 30 ms, so 250 ms of fixed noise versus the 1.5x ratio gives a 280 ms ceiling.
    // Two slow runs of three move the median, so they fail as soon as both exceed it.
    const [first, second] = completeRuns(candidate)
    first.startToTerminalMs = second.startToTerminalMs = 280
    expect(compareNative(baseline, candidate).passed).toBe(true)
    first.startToTerminalMs = second.startToTerminalMs = 281
    const comparison = compareNative(baseline, candidate)
    expect(comparison.passed).toBe(false)
    expect(comparison.rows.filter(row => row.status === 'regressed')).toEqual([{
      scenario: 'short.complete', metric: 'startToTerminalMs.3RunMedian', baseline: 30, candidate: 281, ceiling: 280, status: 'regressed'
    }])
  })

  it('ignores one stalled run in three and two in six, but holds every run to the absolute cap', () => {
    const baseline = report()
    const candidate = structuredClone(baseline)
    completeRuns(candidate)[1].startToTerminalMs = 2000
    const stopImmediate = candidate.results.short.composerSamples.filter(sample => sample.mode === 'stop-immediate')
    expect(stopImmediate).toHaveLength(6)
    const stall = (sample: typeof stopImmediate[number], ms: number) => { sample.sendToTerminalMs = ms; sample.sendToSettledVisibleMs = ms + 10 }
    stall(stopImmediate[0], 980)
    stall(stopImmediate[4], 980)
    expect(compareNative(baseline, candidate).passed).toBe(true)

    // A third stalled run of six moves the median halfway towards it.
    stall(stopImmediate[2], 980)
    expect(compareNative(baseline, candidate).rows.filter(row => row.status === 'regressed')).toEqual([
      { scenario: 'short.button.stop-immediate', metric: 'sendToTerminalMs.6RunMedian', baseline: 50, candidate: 515, ceiling: 300, status: 'regressed' },
      { scenario: 'short.button.stop-immediate', metric: 'sendToSettledVisibleMs.6RunMedian', baseline: 60, candidate: 525, ceiling: 310, status: 'regressed' }
    ])

    stall(stopImmediate[2], 50)
    stopImmediate[2].sendToSettledVisibleMs = 60
    completeRuns(candidate)[1].startToTerminalMs = 2001
    expect(compareNative(baseline, candidate).rows.filter(row => row.status === 'regressed')).toEqual([{
      scenario: 'short.complete', metric: 'startToTerminalMs.3RunMax', baseline: 30, candidate: 2001, ceiling: 2000, status: 'regressed'
    }])
  })

  it('compares the twelve history samples by median and holds their maximum to the absolute cap', () => {
    const baseline = report()
    const candidate = structuredClone(baseline)
    const regressed = () => compareNative(baseline, candidate).rows.filter(row => row.status === 'regressed')
    const samples = candidate.results.short.samples
    // Five stalled samples of twelve leave the median at the fixture's 40 ms.
    for (const sample of samples.slice(0, 5)) sample.nativeOpenMs = 480
    expect(regressed()).toEqual([])
    samples[4].nativeOpenMs = 501
    expect(regressed()).toEqual([{ scenario: 'short', metric: 'nativeOpenMs.fixtureMax', baseline: 40, candidate: 501, ceiling: 500, status: 'regressed' }])
    // With a 40 ms baseline the median ceiling is 40 + max(50, 20) = 90 ms.
    for (const sample of samples) sample.nativeOpenMs = 90
    expect(regressed()).toEqual([])
    for (const sample of samples) sample.nativeOpenMs = 91
    expect(regressed()).toEqual([{ scenario: 'short', metric: 'nativeOpenMs.fixtureMedian', baseline: 40, candidate: 91, ceiling: 90, status: 'regressed' }])
  })

  it('rejects a different revision, environment, harness, driver or compiled artifact', () => {
    const changes: Array<(value: ReturnType<typeof report>) => void> = [
      value => { value.revision = 'other' },
      value => { value.environment.node = '24' },
      value => { value.harness = 'd'.repeat(64) },
      value => { value.results.short.benchmarkSha256 = 'd'.repeat(64) },
      value => { value.results.short.artifactSha256 = 'd'.repeat(64) }
    ]
    for (const change of changes) {
      const repeated = report()
      change(repeated)
      expect(() => assertSameNativeArtifact(report(), repeated)).toThrow('same-artifact control changed')
    }
  })
})

describe('interleaved scenario shards', () => {
  const shards = () => {
    const full = report()
    return Object.keys(nativeWorkloads).map(scenario => ({ ...structuredClone(full),
      results: { [scenario]: structuredClone(full.results[scenario]) } }))
  }

  it('recombines per-scenario shards into the same complete report', () => {
    const full = report()
    const combined = combineNativeShards(shards())
    expect(Object.keys(combined.results).sort()).toEqual(Object.keys(full.results).sort())
    for (const scenario of Object.keys(nativeWorkloads)) expect(combined.results[scenario]).toEqual(full.results[scenario])
    expect(() => validateNative(combined)).not.toThrow()
    expect(exportNativeCounters(combined).observations).toHaveLength(exportNativeCounters(full).observations.length)
  })

  it('rejects shards from another revision, harness, environment or duplicate lane', () => {
    const mutations: Array<(value: ReturnType<typeof report>) => void> = [
      value => { value.revision = 'other' },
      value => { value.harness = 'd'.repeat(64) },
      value => { value.environment.node = '20' },
      value => { value.results.markdown = value.results.short }
    ]
    for (const mutate of mutations) {
      const shard = shards()
      mutate(shard[3])
      expect(() => combineNativeShards(shard)).toThrow()
    }
  })

  it('rejects shards measured on different builds or runtimes of the same revision', () => {
    const mutations: Array<(result: Record<string, unknown>) => void> = [
      result => { result.artifactSha256 = 'd'.repeat(64) },
      result => { result.electron = '43.0.0' },
      result => { result.platform = 'linux/x64' },
      result => { result.node = 'v24.0.0' }
    ]
    for (const mutate of mutations) {
      const shard = shards()
      mutate(Object.values(shard[2].results)[0])
      expect(() => combineNativeShards(shard)).toThrow('different builds or runtimes')
    }
  })

  it('rejects a missing lane and any shard that recorded a failed lane', () => {
    const missing = shards().slice(0, 3)
    expect(() => combineNativeShards(missing)).toThrow('native lane coverage differs')
    const failed = shards()
    failed[1].errors.push({ scenario: 'short', message: 'boom' })
    expect(() => combineNativeShards(failed)).toThrow('failed native lanes cannot pass: [{"scenario":"short","message":"boom"}]')
  })

  it('reports failed execution when all native shards lack results', () => {
    const failed = shards().map((shard, index) => ({
      ...shard, results: {}, errors: [{ scenario: Object.keys(nativeWorkloads)[index], message: 'no native sample' }]
    }))
    expect(() => combineNativeShards(failed)).toThrow('failed native lanes cannot pass')
  })
})

describe('native diagnostic evidence', () => {
  it('retains per-file hashes without changing the existing aggregate fingerprint', () => {
    const directory = mkdtempSync(join(tmpdir(), 'scry-native-artifacts-'))
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    try {
      mkdirSync(join(directory, 'out', 'main'), { recursive: true })
      mkdirSync(join(directory, 'out', 'renderer'), { recursive: true })
      writeFileSync(join(directory, 'out', 'main', 'index.js'), 'main')
      writeFileSync(join(directory, 'out', 'renderer', 'index.html'), 'renderer')
      const files = [
        { path: 'main/index.js', sha256: hash('main') },
        { path: 'renderer/index.html', sha256: hash('renderer') }
      ]
      const artifact = nativeBuildArtifacts(directory)
      expect(artifact.files).toEqual(files)
      expect(artifact.sha256).toBe(hash(files.map(file => `${file.path}\0${file.sha256}\n`).join('')))
      writeFileSync(join(directory, 'out', 'main', 'index.js'), 'changed main')
      const changed = nativeBuildArtifacts(directory)
      expect(changed.sha256).not.toBe(artifact.sha256)
      expect(changed.files[0].sha256).not.toBe(files[0].sha256)
      expect(changed.files[1]).toEqual(files[1])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('preserves startup, start IPC, resources and loss evidence without inventing absent observations', () => {
    const records = ['resource', 'renderer', 'app.startup', 'ipc.agent:start', 'ipc.agent:loadSession', 'health'].map(kind => ({
      build: 'fixture-build', session: 'fixture-session',
      observation: kind.includes('.') ? { kind: 'trace', sample: { name: kind } }
        : kind === 'health' ? { kind, sample: { droppedRecords: 5, closed: true } } : { kind }
    }))
    expect(nativeDiagnosticRecords(records)).toEqual([...records.slice(0, 4), records.at(-1)])
    expect(nativeDiagnosticRecords([])).toEqual([])
  })
})

describe('native performance evidence gate', () => {
  it('freezes the smoke adapter and its history-reader dependency together', () => {
    expect(nativeHarnessFiles).toEqual(expect.arrayContaining([
      'src/main/providers/smoke.ts', 'src/main/providers/smoke-history-reader.ts',
      'scripts/performance-journal.mjs', 'scripts/performance-path-catalogue.mjs',
      'scripts/performance-paths.json', 'scripts/performance-paths/workbench.json',
      '.agents/skills/scry-performance-climb/scripts/timing-run.mjs',
      '.agents/skills/scry-performance-climb/scripts/timing-observation.mjs'
    ]))
  })

  it('freezes every smoke fixture module a frozen smoke module imports', () => {
    // The CI native job copies these files into an older baseline checkout. A smoke
    // module that imports a smoke sibling missing from the list builds against a
    // baseline that may not have it ("Could not resolve ./smoke-paced-stream").
    const frozen = new Set(nativeHarnessFiles)
    const missing: string[] = []
    for (const file of nativeHarnessFiles.filter(path => /^src\/main\/providers\/smoke[^/]*\.ts$/.test(path))) {
      for (const [, specifier] of readFileSync(join(root, file), 'utf8').matchAll(/from '\.\/(smoke[^']*)'/g)) {
        const sibling = `src/main/providers/${specifier}.ts`
        if (!frozen.has(sibling)) missing.push(`${file} -> ${sibling}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('covers the daemon-mode modules in the harness hash and keeps retired in-process results out of the gate', () => {
    expect(nativeHarnessFiles).toEqual(expect.arrayContaining([
      'scripts/session-open-bench-mode.mjs', 'scripts/session-open-bench-daemon.mjs', 'scripts/session-open-lifecycle.mjs'
    ]))
    const inProcess = report()
    inProcess.results.short.mode = 'in-process'
    expect(() => validateNative(inProcess)).toThrow('daemon-mode measurements only')
    const unlabelled = report()
    Reflect.deleteProperty(unlabelled.results.short, 'mode')
    expect(() => validateNative(unlabelled)).toThrow('daemon-mode measurements only')
    const older = report()
    older.results.short.measurementVersion = 7
    expect(() => validateNative(older)).toThrow()
  })

  it('distinguishes the desktop scroll request from an older read without a limit', () => {
    expect(nativeOlderPageTurns).toBe(OLDER_PAGE_LIMIT)
    expect(nativeDefaultOlderPageTurns).toBe(HISTORY_PAGE_BUDGET.older.turns)
    expect(nativeOlderPageTurns).toBe(140)
    expect(nativeDefaultOlderPageTurns).toBe(40)
  })

  it('matches the current initial-page contract without shrinking workloads or accepting lost history', () => {
    expect(nativeInitialPageTurns).toBe(DEFAULT_LOAD_SESSION_TURNS)
    expect(nativeWorkloads).toEqual({ markdown: [40, 32], short: [20, 1], 'short-heavy': [20, 32], paged: [120, 2] })
    const truncated = report()
    truncated.results.paged.samples[0].totalTurns--
    expect(() => validateNative(truncated)).toThrow('initial history page is incomplete')
    const stale = report()
    stale.results.paged.measurementVersion = 6
    expect(() => validateNative(stale)).toThrow()
  })

  it('requires exact same-task mutation calibration rather than ordering unrelated startup windows', () => {
    const noisy = report()
    for (const result of Object.values(noisy.results)) {
      result.counterSensitivity.baseline = workCounters(100)
      result.counterSensitivity.extra = workCounters(2)
    }
    expect(() => validateNative(noisy)).not.toThrow()
    noisy.results.short.counterSensitivity.mutationControl.extra = 0
    expect(() => validateNative(noisy)).toThrow('mutation sensitivity control')
    noisy.results.short.counterSensitivity.mutationControl = { baseline: 1, extra: 2 }
    expect(() => validateNative(noisy)).toThrow('mutation sensitivity control')
    Reflect.deleteProperty(noisy.results.short.counterSensitivity, 'mutationControl')
    expect(() => validateNative(noisy)).toThrow('mutation sensitivity control')
  })

  it('compares matching evidence and detects real latency regressions', () => {
    expect(composerModes).toHaveLength(12)
    expect(composerModes.filter(mode => mode === 'stop-immediate')).toHaveLength(6)
    expect(composerModes.filter(mode => mode === 'complete')).toHaveLength(3)
    expect(composerModes.filter(mode => mode === 'stop-visible')).toHaveLength(3)
    const base = report()
    const counters = exportNativeCounters(base)
    // 4 workloads x (history + 3 send modes + 2 stop modes) x metrics; modes are never mixed.
    expect(counters.observations).toHaveLength(4 * 6 * nativeCounterMetrics.length)
    const runsOf = (scenario: string) => counters.observations.find((observation: { scenario: string }) => observation.scenario === scenario)?.runs
    expect(runsOf('short.send-settled.complete')).toHaveLength(3)
    expect(runsOf('short.send-settled.stop-immediate')).toHaveLength(6)
    expect(runsOf('short.stop-settled.stop-visible')).toHaveLength(3)
    expect(runsOf('short.stop-settled.complete')).toBeUndefined()
    expect(counters.observations.every((observation: { availability: string }) => observation.availability === 'measured')).toBe(true)
    expect(compareNative(base, structuredClone(base)).passed).toBe(true)
    const head = report()
    head.results.markdown.samples[0].nativeOpenMs = 900
    expect(compareNative(base, head).passed).toBe(false)
  })

  it('rejects missing lanes, incomplete terminal/archive evidence and failed execution', () => {
    const missing = report()
    delete missing.results.paged
    expect(() => validateNative(missing)).toThrow('coverage')
    const lost = report()
    lost.results.markdown.lifecycleSamples[0].durableTurns = 0
    expect(() => validateNative(lost)).toThrow()
    const memoryOnly = report()
    memoryOnly.results.markdown.lifecycleSamples[0].diskVerified = false
    expect(() => validateNative(memoryOnly)).toThrow('independently readable')
    const unavailableDb = report()
    unavailableDb.results.markdown.sqliteStats.status = 'unavailable'
    expect(() => validateNative(unavailableDb)).toThrow()
    const receiptOnly = report()
    receiptOnly.results.markdown.lifecycleSamples[1].terminalConfirmed = false
    expect(() => validateNative(receiptOnly)).toThrow()
    const failed = report()
    failed.errors.push({ scenario: 'paged', message: 'fixture failed' })
    expect(() => validateNative(failed)).toThrow('failed native lanes')
  })

  it('rejects button receipts without trusted clicks, visible frames, phase identity or durable output', () => {
    const syntheticSend = report()
    syntheticSend.results.short.composerSamples[0].sendTrusted = false
    expect(() => validateNative(syntheticSend)).toThrow('trusted button click')
    const ineffectiveStop = report()
    ineffectiveStop.results.short.composerSamples[2].stopped = false
    expect(() => validateNative(ineffectiveStop)).toThrow()
    const invisible = report()
    invisible.results.short.composerSamples[1].sendToFirstVisibleMs = NaN
    expect(() => validateNative(invisible)).toThrow('missing button')
    const wrongPhase = report()
    wrongPhase.results.short.composerSamples[0].nativeTurnKnown = true
    expect(() => validateNative(wrongPhase)).toThrow()
    const lost = report()
    lost.results.short.composerSamples[2].diskVerified = false
    expect(() => validateNative(lost)).toThrow('after process exit')
    const missedCycle = report()
    missedCycle.results.short.composerSamples.pop()
    expect(() => validateNative(missedCycle)).toThrow('scenario coverage')
    const regression = report()
    regression.results.short.composerSamples[2].stopToSettledVisibleMs = 1200
    expect(compareNative(report(), regression).passed).toBe(false)
  })

  it('rejects changed workload, untrusted input, missing samples and incomparable runs', () => {
    const changed = report()
    changed.results.short.turnCount--
    expect(() => compareNative(report(), changed)).toThrow('workload')
    const missingContent = report()
    missingContent.results.markdown.samples[0].completeParagraphs--
    expect(() => validateNative(missingContent)).toThrow('lost fixed paragraph')
    const synthetic = report()
    synthetic.results.short.nativeInput.trusted = false
    expect(() => validateNative(synthetic)).toThrow()
    const missing = report()
    missing.results.short.samples.pop()
    expect(() => validateNative(missing)).toThrow()
    const harness = report()
    harness.harness = 'd'.repeat(64)
    expect(() => compareNative(report(), harness)).toThrow('harness')
    const environment = report()
    environment.environment.node = '24'
    expect(() => compareNative(report(), environment)).toThrow('environment')
  })
})
