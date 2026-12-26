import assert from 'node:assert/strict'

// Fixed cohorts, not retries: retain every observation, including the first.
export const composerModes = Array.from({ length: 3 }, () => ['stop-immediate', 'complete', 'stop-visible', 'stop-immediate']).flat()
// Per-operation work counters must be monotonic: CDP LayoutCount/RecalcStyleCount and the
// renderer MutationObserver record count only grow, so a delta is work done by the operation.
// Gauges such as Nodes/JSEventListeners/Documents move with GC timing; they are measured after
// a forced GC by scripts/performance-soak.mjs instead of as per-operation deltas.
export const nativeCounterMetrics = ['LayoutCount', 'RecalcStyleCount', 'DOMMutations']

// Runs inside the real renderer. Observe only: never invoke start/stop or fabricate DOM output.
export function observeComposer(prompt, mode) {
  const state = { prompt, mode, inputTrusted: false, sendTrusted: false, stopTrusted: false, errors: [], visibleFrames: 0, settledFrames: 0 }
  window.__composerProbe = state
  const waiters = new Set()
  window.__waitForComposer = field => new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer); waiters.delete(check)
      if (error) reject(error)
      else resolve()
    }
    const check = () => {
      if (state.errors.length) finish(new Error(state.errors.join('; ')))
      else if (state[field]) finish()
    }
    const timer = setTimeout(() => finish(new Error(`Composer condition timed out: ${field}; ${JSON.stringify(state)}`)), 15000)
    waiters.add(check); check()
  })
  const click = event => {
    // The inline Stop control can also carry the send class.
    if (event.target.closest('button.run-status-stop')) { state.stopAt = performance.now(); state.stopTrusted = event.isTrusted }
    else if (event.target.closest('button.send')) { state.sendAt = performance.now(); state.sendTrusted = event.isTrusted }
  }
  const input = event => {
    if (event.target.matches('textarea') && event.target.value === prompt) state.inputTrusted = event.isTrusted
  }
  document.addEventListener('click', click, true)
  document.addEventListener('input', input, true)
  const offTrace = window.scry.onTrace(events => {
    if (state.sendAt === undefined) return
    for (const event of events) {
      state.runId ??= event.runId
      if (event.runId === state.runId && event.kind === 'harness' && event.stage === 'init' && event.text === `Awaiting native turn: ${prompt}`) state.nativeTurnPending = true
      if (event.runId === state.runId && event.kind === 'model' && ['text', 'text_delta'].includes(event.stage)) state.traceOutputReceiptAt ??= performance.now()
    }
  })
  const offDone = window.scry.onTurnDone(event => {
    if (state.sendAt === undefined) return
    if (state.runId && state.runId !== event.runId) { state.errors.push('terminal identity mismatch'); return }
    state.runId = event.runId
    state.done = event
    state.terminalAt = performance.now()
  })
  const offError = window.scry.onError(event => state.errors.push(event.message))
  // Failure diagnostics, reported only through a timeout error: a visibleReadyAt timeout says the
  // reply never reached the viewport but not why. While the reply is not yet visible, capture the
  // transcript when the run is done and 200/500/1000/3000 ms after the composer settles, so a run
  // that ends on a half-rebuilt transcript shows whether it converged. Samples never carry this.
  const settledOffsets = [200, 500, 1000, 3000]
  const box = rect => rect && ({ top: Math.round(rect.top), bottom: Math.round(rect.bottom), left: Math.round(rect.left), right: Math.round(rect.right), height: Math.round(rect.height) })
  // A streamed reply is split across text nodes by inline markup and reveal spans. Match the
  // exact text over the element's text in document order and map it back to a Range, so the
  // viewport and occlusion checks cover the glyphs instead of one text node.
  const exactRange = (element, expected) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const nodes = []
    let node
    let text = ''
    while ((node = walker.nextNode())) { nodes.push([node, text.length]); text += node.textContent }
    const index = text.indexOf(expected)
    if (index < 0) return null
    const at = offset => {
      for (let i = nodes.length - 1; i >= 0; i--) if (offset >= nodes[i][1]) return [nodes[i][0], offset - nodes[i][1]]
      return null
    }
    const start = at(index), end = at(index + expected.length)
    if (!start || !end) return null
    const range = document.createRange()
    range.setStart(...start); range.setEnd(...end)
    return range
  }
  // inViewport keeps its meaning: some glyph rect intersects the viewport. `clear` also needs
  // the point hit test inside the element, so covered or clipped text never reads as visible.
  const probeRange = (element, range) => {
    let inViewport = false
    let clear = false
    let hit = null
    for (const rect of range.getClientRects()) {
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right)
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom)
      if (!(right > left && bottom > top)) continue
      inViewport = true
      const point = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      hit = point && { tag: point.tagName, className: String(point.className).slice(0, 80), insideModelText: element.contains(point) }
      if (hit?.insideModelText) { clear = true; break }
    }
    return { inViewport, clear, hit }
  }
  const diagnose = (turn, expected) => {
    const chat = document.querySelector('.chat-transcript')
    const all = [...document.querySelectorAll('.transcript-turn')]
    const models = turn ? [...turn.querySelectorAll('.model-text')] : []
    let foundNode = false
    let inViewport = false
    let textRect = null
    let hit = null
    for (const element of models) {
      const range = exactRange(element, expected)
      if (!range) continue
      foundNode = true
      textRect ??= box(range.getClientRects()[0])
      const probe = probeRange(element, range)
      inViewport ||= probe.inViewport
      hit ??= probe.hit
    }
    return {
      prompt, innerWidth, innerHeight,
      chat: chat && { scrollTop: Math.round(chat.scrollTop), scrollHeight: chat.scrollHeight, clientHeight: chat.clientHeight,
        bottomDistance: Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight),
        rect: box(chat.getBoundingClientRect()), ariaBusy: chat.getAttribute('aria-busy') },
      turns: all.length, turnFound: Boolean(turn), turnVirtualized: turn?.dataset.virtualized ?? null,
      turnChildren: turn ? turn.children.length : 0, turnRect: box(turn?.getBoundingClientRect()),
      lastTurnId: all.at(-1)?.dataset.runId ?? null, lastTurnLabel: all.at(-1)?.getAttribute('aria-label') ?? null,
      modelTexts: models.length, foundNode, inViewport, textRect, hit,
      bodyHasText: document.body.innerText.includes(expected),
      historyBanner: document.querySelector('.history-window-range')?.textContent ?? null,
      textareaDisabled: Boolean(document.querySelector('textarea')?.disabled),
      stopButton: Boolean(document.querySelector('button.run-status-stop')), at: Math.round(performance.now() - state.sendAt)
    }
  }
  let frame
  const inspect = () => {
    const turn = [...document.querySelectorAll('.transcript-turn')].find(element => element.dataset.runId === state.runId)
    const expected = `Visible reply: ${prompt}`
    let visible = false
    if (turn) for (const element of turn.querySelectorAll('.model-text')) {
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
      const range = exactRange(element, expected)
      if (range && probeRange(element, range).clear) visible = true
    }
    state.visibleFrames = visible ? state.visibleFrames + 1 : 0
    if (visible) state.firstVisibleAt ??= performance.now()
    if (state.visibleFrames >= 2) state.visibleReadyAt ??= performance.now()
    if (state.done && !state.visibleReadyAt) {
      state.diag ??= { done: diagnose(turn, expected), afterSettled: [] }
      const due = state.settledVisibleAt === undefined ? undefined : settledOffsets[state.diag.afterSettled.length]
      if (due !== undefined && performance.now() - state.settledVisibleAt >= due) state.diag.afterSettled.push({ offsetMs: due, ...diagnose(turn, expected) })
    }
    const stop = document.querySelector('button.run-status-stop')
    if (stop && !stop.disabled && (mode === 'stop-visible' ? state.visibleReadyAt : state.nativeTurnPending)) state.stopReadyAt ??= performance.now()
    const settled = state.done && !document.querySelector('button.run-status-stop') && !document.querySelector('textarea').disabled
    state.settledFrames = settled ? state.settledFrames + 1 : 0
    if (state.settledFrames >= 2) state.settledVisibleAt ??= performance.now()
    for (const check of waiters) check()
    frame = requestAnimationFrame(inspect)
  }
  frame = requestAnimationFrame(inspect)
  window.__disposeComposerProbe = () => {
    cancelAnimationFrame(frame); offTrace(); offDone(); offError()
    document.removeEventListener('click', click, true); document.removeEventListener('input', input, true)
  }
}

export async function probeNativeComposer({ evaluate, wait, click, send, beginCounters, endCounters }) {
  const samples = []
  for (const [index, mode] of composerModes.entries()) {
    const prompt = `native composer ${mode} ${index}`
    await evaluate(`(${observeComposer.toString()})(${JSON.stringify(prompt)}, ${JSON.stringify(mode)})`)
    // The observer already requires two frames. The history driver's wait() adds
    // two more frames per call, so do not use it between readiness and Stop.
    const ready = field => evaluate(`window.__waitForComposer(${JSON.stringify(field)})`)
    try {
      await click(`document.querySelector('textarea')`)
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: process.platform === 'darwin' ? 4 : 2, commands: ['selectAll'] })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' })
      await send('Input.insertText', { text: prompt })
      assert.equal(await evaluate(`document.querySelector('textarea').value`), prompt)
      await wait(`document.querySelector('button.send[aria-label="发送"]:not(:disabled)')`)
      const sendCounterStart = await beginCounters()
      await click(`document.querySelector('button.send[aria-label="发送"]')`)
      let stopCounterStart
      if (mode !== 'complete') {
        await ready('stopReadyAt')
        stopCounterStart = await beginCounters()
        await click(`document.querySelector('button.run-status-stop')`)
      }
      await ready('settledVisibleAt')
      if (mode !== 'stop-immediate') await ready('visibleReadyAt')
      const stopWorkCounters = stopCounterStart ? await endCounters(stopCounterStart) : undefined
      const sendWorkCounters = await endCounters(sendCounterStart)
      // Keep the earliest UI-side observation for diagnostics. The gate compares trace receipts on both builds.
      const state = await evaluate(`(() => {
        const state = window.__composerProbe
        const snapshot = performance.getEntriesByName('scry:history-snapshot-output', 'mark')
          .find(entry => entry.detail?.runId === state.runId && entry.startTime >= state.sendAt)
        const fromSnapshot = snapshot && snapshot.startTime < (state.traceOutputReceiptAt ?? Infinity)
        return { ...state, firstOutputReceiptAt: fromSnapshot ? snapshot.startTime : state.traceOutputReceiptAt,
          firstOutputReceiptSource: fromSnapshot ? 'snapshot' : 'trace' }
      })()`)
      assert.equal(state.inputTrusted, true)
      assert.equal(state.sendTrusted, true)
      assert.equal(Boolean(state.done.stopped), mode !== 'complete')
      if (mode !== 'complete') assert.equal(state.stopTrusted, true)
      if (mode === 'stop-immediate') assert.equal(state.firstOutputReceiptAt, undefined)
      assert.equal(await evaluate(`window.scry.activeRuns().then(runs => runs.some(run => run.runId === ${JSON.stringify(state.runId)}))`), false)
      samples.push({ mode, prompt, runId: state.runId, inputTrusted: state.inputTrusted, sendTrusted: state.sendTrusted, stopTrusted: state.stopTrusted,
        terminalConfirmed: true, stopped: Boolean(state.done.stopped), sendToTerminalMs: state.terminalAt - state.sendAt,
        sendToSettledVisibleMs: state.settledVisibleAt - state.sendAt, sendWorkCounters,
        ...(mode !== 'stop-immediate' ? { sendToOutputReceiptMs: state.firstOutputReceiptAt - state.sendAt, sendToFirstVisibleMs: state.firstVisibleAt - state.sendAt, sendToVisibleReadyMs: state.visibleReadyAt - state.sendAt,
          firstOutputReceiptSource: state.firstOutputReceiptSource, sendToTraceOutputReceiptMs: state.traceOutputReceiptAt === undefined ? undefined : state.traceOutputReceiptAt - state.sendAt } : {}),
        ...(mode !== 'complete' ? { driverStopDispatchMs: state.stopAt - state.stopReadyAt, stopToTerminalMs: state.terminalAt - state.stopAt, stopToSettledVisibleMs: state.settledVisibleAt - state.stopAt, stopWorkCounters } : {}) })
    } finally { await evaluate('window.__disposeComposerProbe()') }
  }
  return samples
}
