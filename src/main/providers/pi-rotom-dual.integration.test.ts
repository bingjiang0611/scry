import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boundedInspectText, PiSessionObserver } from './pi-session-observer'

// Opt-in dual-repo check against Rotom's generated protocol fixtures. Point
// ROTOM_PROTOCOL_FIXTURES at packages/rotom-subagents/test/fixtures/protocol in the
// candidate checkout; the fixtures are built by Rotom's own builders and drift-tested there.
const root = process.env.ROTOM_PROTOCOL_FIXTURES
const load = (name: string) => JSON.parse(readFileSync(join(root!, name), 'utf8'))
const enabled = Boolean(root)

function capabilities() {
  return { snapshot: true, inspect: true, resultDelivery: true, stop: true, status: true, liveness: true }
}

function observerWithBridge(replies: Record<string, (params: unknown) => unknown>) {
  const observer = new PiSessionObserver({ now: () => 10_000 })
  let hooks: { onInstance: (id: string, caps: unknown) => void; onGap: () => void; onFrame: (frame: unknown) => void } | undefined
  const requests: Array<{ op: string; params: unknown }> = []
  observer.attachBridge({
    handoff: (value: typeof hooks) => { hooks = value },
    bindSession() {},
    accept() { return false },
    closed: false,
    async request(op: string, params: unknown) {
      requests.push({ op, params })
      const handler = replies[op]
      return handler ? handler(params) : { ok: false, error: { code: 'unsupported', message: op } }
    },
    dispose() {}
  } as never)
  observer.bind({ sessionId: 'sess-fixture-0001', onWake: () => { wakes.push(1) } })
  const wakes: number[] = []
  return { observer, requests, wakes, hooks: () => hooks! }
}

describe.skipIf(!enabled)('Rotom candidate protocol integration', () => {
  it('maps the candidate liveness answers to protect/release decisions', async () => {
    const liveness = load('session-liveness.json')
    const { observer } = observerWithBridge({
      probeIdle: () => ({ ok: true, data: { status: liveness.answers.whileActive ? 'active' : 'idle' } })
    })
    await expect(observer.probeIdle()).resolves.toMatchObject({ status: 'active' })
    const idle = observerWithBridge({ probeIdle: () => ({ ok: true, data: { status: 'idle' } }) })
    await expect(idle.observer.probeIdle()).resolves.toMatchObject({ status: 'idle' })
  })

  it('suppresses every native candidate batch, including split and late', () => {
    const ledger = load('delivery-ledger.json').records as Array<Record<string, unknown>>
    const accepted = ledger.find((row) => row.owner === 'native' && row.phase === 'accepted')!
    const pending = ledger.find((row) => row.owner === 'native' && row.phase === 'pending')!
    for (const mode of ['single', 'split', 'late'] as const) {
      const { observer, hooks, wakes } = observerWithBridge({})
      const rows = mode === 'split' ? [accepted, pending] : [accepted]
      const runs = rows.map((row) => ({ id: (row.members as Array<{ runId: string }>)[0]!.runId, state: 'running' }))
      const widget = (state: string, at: number) => observer.observe({
        type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
        widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: at,
          runs: runs.map((run) => ({ ...run, state, kind: 'subagent', label: 'worker' }))
        })]
      })
      widget('running', 1)
      observer.observe({ type: 'agent_settled' })
      if (mode !== 'late') rows.forEach((delivery) => hooks().onFrame({ type: 'delivery', delivery }))
      widget('complete', 5)
      if (mode === 'late') hooks().onFrame({ type: 'delivery', delivery: accepted })
      expect(wakes, mode).toEqual([])
    }
  })

  it('reads the candidate snapshot and returns the real inspect reply', async () => {
    const snapshot = load('task-snapshot.json')
    const inspect = load('inspect-reply.json')
    const { observer, requests, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: snapshot }),
      inspect: () => ({ ok: true, data: inspect })
    })
    hooks().onInstance('rotom-instance', capabilities())
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const task = observer.tasks.task('11111111-1111-4111-8111-111111111111')
    expect(task).toMatchObject({ kind: 'subagent', canInspect: true, canStop: true })
    const detail = await observer.inspect(task!.runId)
    expect(detail.ok).toBe(true)
    const text = boundedInspectText((detail as { data: unknown }).data)
    expect(text.text).toContain('Synthetic final output for the fixture.')
    expect(requests.map((request) => request.op)).toContain('inspect')
  })

  it('stops only the confirmed top-level task from the candidate snapshot', async () => {
    const snapshot = load('task-snapshot.json')
    const { observer, requests, hooks } = observerWithBridge({
      readTasks: () => ({ ok: true, data: snapshot }),
      stop: () => ({ ok: true, data: { status: 'stopping' } })
    })
    hooks().onInstance('rotom-instance', capabilities())
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    await expect(observer.stop('11111111-1111-4111-8111-111111111111')).resolves.toMatchObject({ status: 'requested' })
    expect(requests.find((request) => request.op === 'stop')?.params).toEqual({ id: '11111111-1111-4111-8111-111111111111' })
    // The workflow and its steps advertise canStop=false; the observer refuses them before the bridge.
    await expect(observer.stop('22222222-2222-4222-8222-222222222222')).resolves.toMatchObject({ status: 'unavailable' })
  })
})
