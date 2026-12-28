import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validateObservations } from './performance-ratchet.mjs'
import { composerModes, nativeCounterMetrics } from './native-composer-probe.mjs'
export { composerModes, nativeCounterMetrics }

export const nativeWorkloads = { markdown: [40, 32], short: [20, 1], 'short-heavy': [20, 32], paged: [120, 2] }
// Match the existing default in bootstrap/history-archive.ts, not the older-page size.
// Seeded workloads and full history recovery remain unchanged.
export const nativeInitialPageTurns = 10
export const nativeOlderPageTurns = 140
export const nativeDefaultOlderPageTurns = 40
export const nativeHarnessFiles = ['scripts/performance-native.mjs', 'scripts/session-open-bench.mjs', 'scripts/electron-debug-port.mjs', 'scripts/session-open-fixture.mjs', 'scripts/session-open-history.mjs', 'scripts/session-open-timing.mjs', 'scripts/session-open-lifecycle.mjs', 'scripts/session-open-bench-mode.mjs', 'scripts/session-open-bench-daemon.mjs', 'scripts/native-composer-probe.mjs', 'src/main/providers/smoke.ts', 'src/main/providers/smoke-history-reader.ts', 'src/main/providers/smoke-paced-stream.ts', 'src/main/providers/smoke-scenarios.ts', 'scripts/owned-app-processes.mjs', 'scripts/hidden-electron-windows.cjs', 'scripts/performance-report.mjs', 'scripts/performance-journal.mjs', 'scripts/performance-path-catalogue.mjs', 'scripts/performance-paths.json', 'scripts/performance-paths/workbench.json', 'scripts/performance-native-run.mjs', '.agents/skills/scry-performance-climb/scripts/timing-run.mjs', '.agents/skills/scry-performance-climb/scripts/timing-observation.mjs']
const composerMetrics = mode => ['sendToTerminalMs', 'sendToSettledVisibleMs',
  ...(mode !== 'stop-immediate' ? ['sendToTraceOutputReceiptMs', 'sendToFirstVisibleMs', 'sendToVisibleReadyMs'] : []),
  ...(mode !== 'complete' ? ['stopToTerminalMs', 'stopToSettledVisibleMs'] : [])]
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const integerCounter = value => Number.isSafeInteger(value) && value >= 0
const assertCounters = (counters, label) => {
  assert.ok(counters && nativeCounterMetrics.every(metric => integerCounter(counters[metric])), `missing ${label} work counters`)
}

export function nativeBuildArtifacts(projectRoot) {
  const artifactDir = join(projectRoot, 'out')
  const digest = createHash('sha256')
  const files = []
  for (const path of readdirSync(artifactDir, { recursive: true }).sort()) {
    if (!statSync(join(artifactDir, path)).isFile()) continue
    const sha256 = createHash('sha256').update(readFileSync(join(artifactDir, path))).digest('hex')
    files.push({ path, sha256 })
    digest.update(`${path}\0${sha256}\n`)
  }
  return { sha256: digest.digest('hex'), files }
}

// Retain existing isolated-App observations after measurement; do not add sampling
// or use diagnostics to override a failed budget.
export function nativeDiagnosticRecords(records) {
  return records.filter(({ observation }) => {
    if (['resource', 'renderer', 'health'].includes(observation.kind)) return true
    return observation.kind === 'trace' && ['app.startup', 'ipc.agent:start'].includes(observation.sample.name)
  })
}

export function exportNativeCounters(report) {
  const observations = []
  const add = (scenario, operation, workload, runsByMetric) => {
    for (const [index, metric] of nativeCounterMetrics.entries()) {
      observations.push({ scenario: `${scenario}.${operation}`, metric: `ui.${metric}`, layer: 'ui', unit: 'count', workload,
        source: 'hidden Electron CDP Performance.getMetrics deltas plus MutationObserver record count', availability: 'measured', runs: runsByMetric[index] })
    }
  }
  for (const [scenario, result] of Object.entries(report.results ?? {})) {
    const workload = `native-${scenario};turns=${result.turnCount};sections=${result.sections}`
    add(scenario, 'history-open', workload, nativeCounterMetrics.map(metric => result.samples.map(sample => sample.workCounters[metric])))
    // One metric per button mode: completion, immediate stop and visible stop do different work,
    // so mixing them would turn mode differences into apparent run-to-run instability.
    for (const mode of new Set(composerModes)) {
      const samples = result.composerSamples.filter(sample => sample.mode === mode)
      add(scenario, `send-settled.${mode}`, workload, nativeCounterMetrics.map(metric => samples.map(sample => sample.sendWorkCounters[metric])))
      if (mode !== 'complete') add(scenario, `stop-settled.${mode}`, workload, nativeCounterMetrics.map(metric => samples.map(sample => sample.stopWorkCounters[metric])))
    }
  }
  return validateObservations({ schema: 1, revision: report.revision, observations })
}
const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]

export function validateNative(report) {
  assert.equal(report.schema, 1)
  // Name each failed lane: the bench exits 0 and keeps the error only in its JSON, so without this
  // the job log says that a lane failed but not which one or why.
  assert.equal(report.errors.length, 0, `failed native lanes cannot pass: ${JSON.stringify(report.errors.map(({ scenario, message }) =>
    ({ scenario, message: String(message).slice(0, 10000) })))}`)
  assert.deepEqual(Object.keys(report.results).sort(), Object.keys(nativeWorkloads).sort(), 'native lane coverage differs')
  for (const [name, result] of Object.entries(report.results)) {
    // Version 8: S3 removed the in-process App, so the bench measures the App with its
    // daemon (mode 'daemon'); base and candidate run the same frozen harness.
    assert.equal(result.measurementVersion, 8)
    assert.equal(result.mode, 'daemon', 'native gate compares daemon-mode measurements only')
    assert.deepEqual([result.turnCount, result.sections], nativeWorkloads[name], 'native workload differs')
    assert.equal(result.scenario, name)
    assert.equal(result.warmups, 2)
    assert.equal(result.iterations, 12)
    assert.equal(result.samples.length, 12)
    assert.equal(result.firstOpens.length, 2)
    assert.match(result.artifactSha256, /^[a-f0-9]{64}$/)
    assert.match(result.benchmarkSha256, /^[a-f0-9]{64}$/)
    assert.ok(result.cleanup.tracked > 0, 'owned App cleanup is required')
    assert.equal(result.nativeInput.trusted, true)
    assert.ok(finite(result.nativeInput.frameReadyMs))
    assert.ok(finite(result.startupDriverReadyMs))
    assert.equal(result.sqliteStats.status, 'ready')
    assert.equal(result.sqliteStats.turns, 18, 'all six IPC and twelve button runs must reach SQLite')
    assert.ok(finite(result.sqliteStats.readMs))
    assert.equal(result.counterSensitivity?.passed, true, 'native work counter sensitivity control must pass')
    assertCounters(result.counterSensitivity?.baseline, `${name} sensitivity baseline`)
    assertCounters(result.counterSensitivity?.extra, `${name} sensitivity extra`)
    assert.deepEqual(result.counterSensitivity.mutationControl, { baseline: 0, extra: 2 }, 'mutation sensitivity control must prove both observed mutations')
    for (const sample of result.samples) {
      assert.equal(sample.totalTurns, Math.min(nativeInitialPageTurns, result.turnCount), 'initial history page is incomplete')
      assert.equal(sample.completeParagraphs, result.sections, 'renderer lost fixed paragraph content')
      for (const metric of ['nativeOpenMs', 'handlerDelayMs', 'scriptMs', 'domNodes']) assert.ok(finite(sample[metric]), `missing ${name}.${metric}`)
      assert.ok(sample.domNodes > 0)
      assertCounters(sample.workCounters, `${name} history open`)
    }
    assert.deepEqual(result.composerSamples.map(sample => sample.mode), composerModes, 'native button scenario coverage differs')
    assert.equal(new Set(result.composerSamples.map(sample => sample.runId)).size, 12, 'native button runs must have distinct identities')
    for (const [index, sample] of result.composerSamples.entries()) {
      assert.equal(typeof sample.runId, 'string')
      assert.ok(sample.runId.length > 0)
      assert.equal(sample.prompt, `native composer ${sample.mode} ${index}`)
      assert.equal(sample.inputTrusted, true)
      assert.equal(sample.sendTrusted, true, 'Send must originate from a trusted button click')
      assert.equal(sample.stopTrusted, sample.mode !== 'complete', 'Stop must originate from a trusted button click')
      assert.equal(sample.terminalConfirmed, true)
      assert.equal(sample.stopped, sample.mode !== 'complete')
      assert.equal(sample.nativeTurnKnown, sample.mode !== 'stop-immediate')
      assert.equal(sample.diskVerified, true, 'button output must be independently readable after process exit')
      assertCounters(sample.sendWorkCounters, `${name} send settled`)
      if (sample.stopped) assertCounters(sample.stopWorkCounters, `${name} stop settled`)
      for (const metric of composerMetrics(sample.mode)) assert.ok(finite(sample[metric]), `missing button ${metric}`)
      assert.ok(sample.sendToSettledVisibleMs >= sample.sendToTerminalMs)
      if (sample.mode !== 'stop-immediate') {
        assert.ok(finite(sample.sendToOutputReceiptMs), 'missing earliest observed output receipt')
        assert.ok(sample.sendToTraceOutputReceiptMs >= sample.sendToOutputReceiptMs)
        assert.ok(sample.sendToFirstVisibleMs >= sample.sendToOutputReceiptMs)
        assert.ok(sample.sendToVisibleReadyMs >= sample.sendToFirstVisibleMs)
      }
      if (sample.stopped) {
        assert.ok(finite(sample.driverStopDispatchMs))
        assert.ok(sample.stopToSettledVisibleMs >= sample.stopToTerminalMs)
      }
    }
    assert.equal(result.lifecycleSamples.length, 6)
    for (const stopped of [false, true]) {
      const cycles = result.lifecycleSamples.filter(cycle => cycle.stopped === stopped)
      assert.equal(cycles.length, 3)
      for (const cycle of cycles) {
        assert.equal(cycle.terminalConfirmed, true)
        assert.equal(cycle.durableTurns, 1)
        assert.equal(cycle.diskVerified, true, 'archive must be independently readable after process exit')
        const metrics = ['startReceiptMs', 'firstOutputReceiptMs', 'startToTerminalMs', 'terminalToReadableArchiveMs', ...(stopped ? ['stopReceiptMs', 'stopToTerminalMs'] : [])]
        for (const metric of metrics) assert.ok(finite(cycle[metric]), `missing lifecycle ${metric}`)
      }
    }
  }
}

export function assertSameNativeArtifact(first, repeated) {
  validateNative(first)
  validateNative(repeated)
  assert.equal(first.revision, repeated.revision, 'same-artifact control changed revision')
  assert.equal(first.harness, repeated.harness, 'same-artifact control changed harness')
  assert.deepEqual(first.environment, repeated.environment, 'same-artifact control changed environment')
  for (const scenario of Object.keys(nativeWorkloads)) {
    assert.equal(first.results[scenario].artifactSha256, repeated.results[scenario].artifactSha256, `${scenario}: same-artifact control changed build`)
    assert.equal(first.results[scenario].benchmarkSha256, repeated.results[scenario].benchmarkSha256, `${scenario}: same-artifact control changed driver`)
  }
}

// Button and lifecycle timings compare the median of each row's three or six runs, not the maximum.
// Every native scenario runs on a shared hosted 3-core runner, where a single 100–300 ms scheduling
// stall inside one run is common. With the maximum, one stall moved the row: same-artifact controls
// failed 3 and 8 rows on 2026-11-06 even with 250 ms of noise, and again in W26 (identical builds
// 260–311 ms apart). The median ignores one stalled run in three and two in six, while a regression
// that slows every run still moves it. The maintainer approved switching the statistic and keeping
// the 250 ms allowance unchanged. The maximum stays bounded by the unchanged absolute caps, so a
// run that hangs is still caught. Raising the allowance needs maintainer approval and fresh
// same-artifact evidence.
const RUN_NOISE_MS = 250

const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function compareNative(base, head) {
  validateNative(base)
  validateNative(head)
  assert.equal(base.harness, head.harness, 'native harness differs')
  assert.match(base.harness, /^[a-f0-9]{64}$/)
  assert.deepEqual(base.environment, head.environment, 'native environment differs')
  const rows = []
  const add = (scenario, metric, baseline, candidate, absolute, noise = 50, ratio = 0.5) => {
    const ceiling = Math.min(absolute, baseline + Math.max(noise, baseline * ratio))
    rows.push({ scenario, metric, baseline, candidate, ceiling, status: candidate <= ceiling ? 'pass' : 'regressed' })
  }
  // A run row compares its median with the baseline's; its maximum answers only to the absolute cap.
  const addRuns = (scenario, metric, before, after, absolute) => {
    add(scenario, `${metric}.${before.length}RunMedian`, median(before), median(after), absolute, RUN_NOISE_MS)
    const baseline = Math.max(...before), candidate = Math.max(...after)
    rows.push({ scenario, metric: `${metric}.${before.length}RunMax`, baseline, candidate, ceiling: absolute, status: candidate <= absolute ? 'pass' : 'regressed' })
  }
  for (const name of Object.keys(nativeWorkloads)) {
    const before = base.results[name], after = head.results[name]
    assert.equal(before.benchmarkSha256, after.benchmarkSha256)
    assert.deepEqual([before.platform, before.node, before.electron], [after.platform, after.node, after.electron])
    // Twelve warm samples: their p95 was the twelfth, i.e. the maximum, so these rows compare the
    // median too (with their own 50 ms allowance) and hold the maximum to the absolute cap.
    for (const [metric, ceiling] of Object.entries({ nativeOpenMs: 500, handlerDelayMs: 100, scriptMs: 300 })) {
      add(name, `${metric}.fixtureMedian`, median(before.samples.map(sample => sample[metric])), median(after.samples.map(sample => sample[metric])), ceiling)
      const candidateMax = Math.max(...after.samples.map(sample => sample[metric]))
      rows.push({ scenario: name, metric: `${metric}.fixtureMax`, baseline: Math.max(...before.samples.map(sample => sample[metric])), candidate: candidateMax,
        ceiling, status: candidateMax <= ceiling ? 'pass' : 'regressed' })
    }
    add(name, 'domNodes.fixtureP95', p95(before.samples.map(sample => sample.domNodes)), p95(after.samples.map(sample => sample.domNodes)), 30000, 0, 0.05)
    add(name, 'startup.driverReady.singleMs', before.startupDriverReadyMs, after.startupDriverReadyMs, 10000, 500)
    add(name, 'input.twoFrames.singleMs', before.nativeInput.frameReadyMs, after.nativeInput.frameReadyMs, 250)
    assert.equal(before.sqliteStats.turns, after.sqliteStats.turns, 'fixed SQLite turn count changed')
    add(name, 'sqlite.stats.singleMs', before.sqliteStats.readMs, after.sqliteStats.readMs, 500)
    for (const mode of new Set(composerModes)) {
      for (const metric of composerMetrics(mode)) {
        const values = report => report.composerSamples.filter(sample => sample.mode === mode).map(sample => sample[metric])
        addRuns(`${name}.button.${mode}`, metric, values(before), values(after), 1000)
      }
    }
    for (const stopped of [false, true]) {
      const metrics = ['startReceiptMs', 'firstOutputReceiptMs', 'startToTerminalMs', 'terminalToReadableArchiveMs', ...(stopped ? ['stopReceiptMs', 'stopToTerminalMs'] : [])]
      for (const metric of metrics) {
        const values = report => report.lifecycleSamples.filter(sample => sample.stopped === stopped).map(sample => sample[metric])
        addRuns(`${name}.${stopped ? 'interrupt' : 'complete'}`, metric, values(before), values(after), 2000)
      }
    }
  }
  return { schema: 1, passed: rows.every(row => row.status === 'pass'), baseline: base.revision, candidate: head.revision, rows }
}

export function formatNative(report) {
  return ['## Native App performance', `Baseline: \`${report.baseline}\` · candidate: \`${report.candidate}\``, '',
    '| Scenario | Boundary | Base | Candidate | Ceiling | Result |', '|---|---|---:|---:|---:|---|',
    ...report.rows.map(row => `| ${row.scenario} | ${row.metric} | ${row.baseline.toFixed(2)} | ${row.candidate.toFixed(2)} | ${row.ceiling.toFixed(2)} | ${row.status} |`), '',
    'Hidden real Electron main/preload/renderer; GPU disabled. History uses trusted native clicks and two stable frames. Input uses a trusted input event and two frames. Startup includes driver readiness polling. The separately labelled IPC lifecycle remains distinct. Button acceptance uses trusted Send/Stop clicks, real assistant text hit-tested in the viewport across two frames, terminal notification, idle composer across two frames, and independently readable output after App exit. The offline Provider waits for actual cancellation, without timed completion.',
    'Twelve warm history samples, one restart/input observation, three complete and three interrupted IPC runs per workload. Three fixed button cohorts each contain: stop before native turn identity, complete, stop after visible output, then early stop again; SQLite must retain all eighteen runs. Every primary observation is retained, without retries or discarded warmups. After a valid comparison fails, one separately labelled same-artifact diagnostic may run; it cannot replace either primary report or change the failed gate. Button and lifecycle rows compare run medians with the baseline; run maxima are held only to the absolute caps. Neither is a statistical latency estimate. Send-to-output compares the same trace callback on both builds. The earliest trace or renderer snapshot remains diagnostic. Send-to-terminal totals on interrupted runs include driver dispatch time, recorded separately as driverStopDispatchMs. Fixture medians and maxima are NOT daily-use latency percentiles. These initial absolute guardrails are conservative, not user SLOs; relative checks catch changes. No paid Provider, real phone or external network is exercised.', ''].join('\n')
}

