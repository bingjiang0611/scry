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
  return { send, finish: () => onDone!({ runId: 'run-1', stopped: false }) }
}

afterEach(() => {
  vi.useRealTimers()
  for (const name of ['window', 'innerWidth', 'innerHeight', 'requestAnimationFrame', 'cancelAnimationFrame', 'document', 'scry', '__composerProbe', '__waitForComposer', '__disposeComposerProbe']) {
    delete (globalThis as Record<string, unknown>)[name]
  }
})

describe('native composer probe failure diagnostics', () => {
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
