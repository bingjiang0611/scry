import { afterEach, describe, expect, it, vi } from 'vitest'
import { observeComposer } from './native-composer-probe.mjs'

// A renderer whose run finishes but never mounts the reply: the shape of the intermittent
// visibleReadyAt timeout on the shared macOS runner.
function stubRenderer() {
  let onDone: ((event: unknown) => void) | undefined
  const listeners = new Map<string, (event: unknown) => void>()
  const textarea = { disabled: false }
  const globals = globalThis as Record<string, unknown>
  globals.window = globalThis
  globals.innerWidth = 1280
  globals.innerHeight = 880
  globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 16) as unknown as number
  globals.cancelAnimationFrame = (handle: number) => clearTimeout(handle)
  globals.document = {
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector === 'textarea' ? textarea : null,
    body: { innerText: '' }
  }
  globals.scry = {
    onTrace: () => () => undefined,
    onTurnDone: (listener: (event: unknown) => void) => { onDone = listener; return () => undefined },
    onError: () => () => undefined
  }
  const send = () => listeners.get('click')!({ target: { closest: (selector: string) => selector === 'button.send' }, isTrusted: true })
  const stop = () => listeners.get('click')!({
    target: { closest: (selector: string) => ['button.send', 'button.run-status-stop'].includes(selector) },
    isTrusted: true
  })
  return { send, stop, finish: () => onDone!({ runId: 'run-1', stopped: false }) }
}

afterEach(() => {
  vi.useRealTimers()
  for (const name of ['window', 'innerWidth', 'innerHeight', 'NodeFilter', 'requestAnimationFrame', 'cancelAnimationFrame', 'document', 'scry', '__composerProbe', '__waitForComposer', '__disposeComposerProbe']) {
    delete (globalThis as Record<string, unknown>)[name]
  }
})

type Rect = { top: number; bottom: number; left: number; right: number }
const reply = 'Visible reply: native composer complete 1'

// Only the members observeComposer reads. A reply split across text nodes mirrors the reveal
// spans, and elementFromPoint decides occlusion; no other DOM behavior is simulated.
function stubScene({ turns, rect = { top: 300, bottom: 320, left: 400, right: 800 }, covered = false }: {
  turns: Array<{ runId: string; models: string[][]; user?: string }>
  rect?: Rect
  covered?: boolean
}) {
  const globals = globalThis as Record<string, unknown>
  const listeners = new Map<string, (event: unknown) => void>()
  const frames: Array<() => void> = []
  let onTrace: ((events: unknown[]) => void) | undefined
  const model = (parts: string[]) => {
    const nodes = parts.map(textContent => ({ textContent }))
    const element = { nodes, checkVisibility: () => true, contains: (candidate: unknown) => candidate === element }
    return element
  }
  const turnElements = turns.map(turn => {
    const models = turn.models.map(model)
    return { dataset: { runId: turn.runId }, models, user: turn.user ?? '', querySelectorAll: (selector: string) => selector === '.model-text' ? models : [] }
  })
  globals.window = globalThis
  globals.innerWidth = 1280
  globals.innerHeight = 880
  globals.NodeFilter = { SHOW_TEXT: 4 }
  globals.requestAnimationFrame = (callback: () => void) => frames.push(callback)
  globals.cancelAnimationFrame = () => undefined
  globals.document = {
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    querySelectorAll: (selector: string) => selector === '.transcript-turn' ? turnElements : [],
    querySelector: (selector: string) => selector === 'textarea' ? { disabled: false } : null,
    createTreeWalker: (root: { nodes: Array<{ textContent: string }> }) => { let index = 0; return { nextNode: () => root.nodes[index++] ?? null } },
    createRange: () => {
      let start: unknown, end: unknown
      return {
        setStart: (node: unknown) => { start = node },
        setEnd: (node: unknown) => { end = node },
        getClientRects: () => start && end ? [rect] : []
      }
    },
    elementFromPoint: () => covered ? {} : turnElements[0]?.models[0] ?? null,
    body: { innerText: turns.map(turn => [turn.user ?? '', ...turn.models.flat()].join(' ')).join('\n') }
  }
  globals.scry = {
    onTrace: (listener: (events: unknown[]) => void) => { onTrace = listener; return () => undefined },
    onTurnDone: () => () => undefined,
    onError: () => () => undefined
  }
  return {
    send: () => listeners.get('click')!({ target: { closest: (selector: string) => selector === 'button.send' }, isTrusted: true }),
    trace: (runId: string) => onTrace!([{ runId }]),
    frame: () => frames.shift()!(),
    state: () => globals.__composerProbe as { visibleFrames: number; visibleReadyAt?: number; firstVisibleAt?: number }
  }
}

describe('native composer probe failure diagnostics', () => {
  it('preserves the start time when the same button changes from Send to Stop', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const renderer = stubRenderer()
    observeComposer('native composer stop-visible 2', 'stop-visible')
    const probe = globalThis as unknown as { __composerProbe: { sendAt: number; stopAt: number } }
    renderer.send()
    const start = probe.__composerProbe.sendAt
    vi.advanceTimersByTime(100)
    renderer.stop()
    expect(probe.__composerProbe.sendAt).toBe(start)
    expect(probe.__composerProbe.stopAt - start).toBe(100)
  })

  it('reports the transcript at done and 200/500/1000/3000 ms after settling when the reply never appears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const renderer = stubRenderer()
    observeComposer('native composer complete 1', 'complete')
    const probe = globalThis as unknown as { __waitForComposer: (field: string) => Promise<void>; __composerProbe: Record<string, unknown> }
    renderer.send()
    renderer.finish()
    const settled = probe.__waitForComposer('settledVisibleAt')
    await vi.advanceTimersByTimeAsync(100)
    await settled
    const visible = probe.__waitForComposer('visibleReadyAt').then(() => '', (error: Error) => error.message)
    await vi.advanceTimersByTimeAsync(15_100)
    const message = await visible
    expect(message).toMatch(/^Composer condition timed out: visibleReadyAt; /)
    const state = JSON.parse(message.slice(message.indexOf('; ') + 2))
    expect(state.diag.done).toMatchObject({ prompt: 'native composer complete 1', turnFound: false, modelTexts: 0, bodyHasText: false, textareaDisabled: false })
    expect(state.diag.afterSettled.map((snapshot: { offsetMs: number }) => snapshot.offsetMs)).toEqual([200, 500, 1000, 3000])
    expect(state.diag.afterSettled.every((snapshot: { turnFound: boolean }) => snapshot.turnFound === false)).toBe(true)
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
  })
})

describe('native composer visible reply', () => {
  it('matches a reply split across text nodes and needs two consecutive visible frames', () => {
    const scene = stubScene({ turns: [{ runId: 'run-1', models: [['Visible reply: native ', 'composer complete 1']] }] })
    observeComposer('native composer complete 1', 'complete')
    scene.send()
    scene.trace('run-1')
    scene.frame()
    expect(scene.state().visibleFrames).toBe(1)
    expect(scene.state().visibleReadyAt).toBeUndefined()
    scene.frame()
    expect(scene.state().firstVisibleAt).toBeTypeOf('number')
    expect(scene.state().visibleReadyAt).toBeTypeOf('number')
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
  })

  it('rejects covered and offscreen glyphs', () => {
    const covered = stubScene({ turns: [{ runId: 'run-1', models: [[reply]] }], covered: true })
    observeComposer('native composer complete 1', 'complete')
    covered.send()
    covered.trace('run-1')
    covered.frame(); covered.frame()
    expect(covered.state().visibleFrames).toBe(0)
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
    const offscreen = stubScene({ turns: [{ runId: 'run-1', models: [[reply]] }], rect: { top: 900, bottom: 940, left: 400, right: 800 } })
    observeComposer('native composer complete 1', 'complete')
    offscreen.send()
    offscreen.trace('run-1')
    offscreen.frame(); offscreen.frame()
    expect(offscreen.state().visibleFrames).toBe(0)
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
  })

  it('only matches the assistant reply in the current turn, not the echoed user input', () => {
    const echoed = stubScene({ turns: [{ runId: 'run-1', models: [], user: reply }] })
    observeComposer('native composer complete 1', 'complete')
    echoed.send()
    echoed.trace('run-1')
    expect((globalThis as unknown as { document: { body: { innerText: string } } }).document.body.innerText).toContain(reply)
    echoed.frame(); echoed.frame()
    expect(echoed.state().visibleFrames).toBe(0)
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
    const otherTurn = stubScene({ turns: [{ runId: 'run-1', models: [['thinking']] }, { runId: 'run-2', models: [[reply]] }] })
    observeComposer('native composer complete 1', 'complete')
    otherTurn.send()
    otherTurn.trace('run-1')
    otherTurn.frame(); otherTurn.frame()
    expect(otherTurn.state().visibleFrames).toBe(0)
    ;(globalThis as unknown as { __disposeComposerProbe: () => void }).__disposeComposerProbe()
  })
})
