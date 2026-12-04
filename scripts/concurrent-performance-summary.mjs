import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const sum = values => values.reduce((total, value) => total + value, 0)
const mib = value => value / 1024 / 1024

// The current renderer consumes one selected run's scoped stream. A successful
// ACK proves that the production router accepted a post-commit batch receipt.
export function assertScopedDelivery(main, runId, startedAt, settledAt) {
  assert.ok(Array.isArray(main.scopedTrace), 'Scoped delivery was not collected')
  assert.equal(main.scopedTraceTruncated, false, 'Scoped delivery log exceeded its bound')
  const rows = main.scopedTrace.filter(row => row.at >= startedAt && row.at <= settledAt)
  const subscriptions = rows.filter(row => row.kind === 'subscribe' && row.status === 'subscribed' && row.runId === runId)
  assert.ok(subscriptions.length, 'Selected run needs a successful scoped snapshot')
  assert.ok(rows.some(row => row.kind === 'ack' && row.accepted === true && row.bytes > 0 &&
    subscriptions.some(subscription => subscription.subscriptionId === row.subscriptionId)),
  'Selected run needs an accepted post-commit batch receipt')
}

export function summarizeConcurrent(report) {
  assert.equal(report.schema, 1)
  assert.equal(report.archiveVerified, true, 'Every run must survive as an App archive turn')
  const { startedAt, settledAt, main } = report
  const samples = main.samples.filter(sample => sample.at >= startedAt && sample.at <= settledAt)
  assert.ok(samples.length >= 2, 'Not enough overlapping resource samples')
  const before = main.samples.filter(sample => sample.at <= startedAt).at(-1)
  const after = main.samples.find(sample => sample.at >= settledAt)
  assert.ok(before && after, 'Resource samples must bracket the measured operation')
  // The runner waits at least three seconds before requesting shutdown. Never use will-quit samples.
  const idleAfter = main.samples.filter(sample => sample.at >= settledAt + 2000 && sample.at <= settledAt + 2800).at(-1)
  assert.ok(idleAfter, 'Missing pre-shutdown idle memory sample')
  const elapsedMs = settledAt - startedAt
  const resourceWindowMs = after.at - before.at
  const counters = Object.fromEntries(Object.keys(after.counters).map(key => [key, after.counters[key] - before.counters[key]]))
  const processCpuMs = type => {
    const byPid = new Map()
    for (const sample of [before, ...samples, after]) {
      for (const process of sample.processes.filter(p => p.type === type)) {
        const usage = process.cpu.cumulativeCPUUsage
        if (typeof usage !== 'number') continue
        const entry = byPid.get(process.pid) ?? { first: usage, last: usage }
        entry.last = usage
        byPid.set(process.pid, entry)
      }
    }
    assert.ok(byPid.size, `No ${type} CPU samples`)
    return sum([...byPid.values()].map(entry => entry.last - entry.first)) * 1000
  }
  const peakWorkingSet = type => {
    const values = samples.flatMap(sample => sample.processes.filter(p => p.type === type)
      .map(p => p.memory?.workingSetSize).filter(value => typeof value === 'number'))
    return values.length ? Math.max(...values) / 1024 : null
  }
  const memory = sample => ({ mainRssMiB: mib(sample.rss), rendererWorkingSetMiB: sample.processes.filter(p => p.type === 'Tab')
    .map(p => p.memory?.workingSetSize / 1024) })
  const calls = main.ipc.filter(call => call.at >= startedAt && call.at <= settledAt)
  return {
    count: report.count, elapsedMs, resourceWindowMs, samples: samples.length, animatedTitles: report.result?.ui?.animatedTitles,
    mainCpuMs: processCpuMs('Browser'), rendererCpuMs: processCpuMs('Tab'), gpuCpuMs: processCpuMs('GPU'),
    measuredCpuMs: processCpuMs('Browser') + processCpuMs('Tab') + processCpuMs('GPU'),
    mainCpuOneCorePct: processCpuMs('Browser') / resourceWindowMs * 100,
    peakMainRssMiB: mib(Math.max(...samples.map(sample => sample.rss))),
    peakRendererWorkingSetMiB: peakWorkingSet('Tab'),
    idleBefore: memory(before), idleAfter: memory(idleAfter), idleAfterAt: idleAfter.at,
    maxIntervalEventLoopP95Ms: Math.max(...samples.map(sample => sample.eventLoopP95Ms)),
    maxEventLoopDelayMs: Math.max(...samples.map(sample => sample.eventLoopMaxMs)),
    counters,
    activeRuns: { calls: calls.length, jsonBytes: sum(calls.map(call => call.jsonBytes)),
      maxConcurrent: Math.max(0, ...calls.map(call => call.runs)), handlerAndProbeMs: sum(calls.map(call => call.ms)) },
    scopedTrace: main.scopedTrace ? { status: 'measured',
      subscriptions: main.scopedTrace.filter(row => row.at >= startedAt && row.at <= settledAt && row.kind === 'subscribe' && row.status === 'subscribed').length,
      acceptedBatches: main.scopedTrace.filter(row => row.at >= startedAt && row.at <= settledAt && row.kind === 'ack' && row.accepted === true).length,
      acceptedPayloadBytes: sum(main.scopedTrace.filter(row => row.at >= startedAt && row.at <= settledAt && row.kind === 'ack' && row.accepted === true).map(row => row.bytes)),
      truncated: main.scopedTraceTruncated
    } : { status: 'unavailable', reason: 'Scoped delivery was not collected' },
    rendererMetrics: report.rendererMetrics, trace: report.trace?.complete ? report.trace : { status: 'unavailable', reason: 'Trace completion was not acknowledged' },
    archiveVerified: report.archiveVerified,
    highLoad: Math.max(report.initialLoad[0], report.finalLoad[0]) > report.cores,
    temp: report.temp, harnessHash: report.harnessHash
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(process.argv.slice(2).map(path => summarizeConcurrent(JSON.parse(readFileSync(path, 'utf8')))), null, 2))
}
