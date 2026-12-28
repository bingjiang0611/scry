import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

// Production App/composer/IPC/trace persistence with only the Provider replaced.
// Never uses real credentials or dispatches a real Provider request.
export async function exerciseTerminalSteer({ cdp, evaluate, workspace, conversationInputs, userDataDir }) {
  const wait = (expression, deadlineMs = 10000) => evaluate(`new Promise((resolve, reject) => {
    const check = () => { if (${expression}) { clearTimeout(timer); observer.disconnect(); resolve(true) } }
    const observer = new MutationObserver(check)
    const timer = setTimeout(() => { observer.disconnect(); reject(new Error(${JSON.stringify(`Steer App condition timed out: ${expression}`)})) }, ${deadlineMs})
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    check()
  })`)
  const click = async selector => {
    // Entrance motion eases blocks open over --duration-md, so a control can exist before it is
    // hittable. Keep failing when it never becomes hittable, but do not click mid-animation.
    const point = await evaluate(`(async () => {
      const deadline = Date.now() + 4_000
      let hit = null
      for (;;) {
        const node = document.querySelector(${JSON.stringify(selector)})
        if (node && !node.disabled) {
          const box = node.getBoundingClientRect()
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          hit = document.elementFromPoint(point.x, point.y)
          if (node.contains(hit)) return point
        } else hit = null
        if (Date.now() > deadline) throw new Error('Missing, disabled or occluded control: ' + ${JSON.stringify(selector)} + ' hit=' + (hit ? hit.tagName + '.' + hit.className : 'none'))
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }
  const send = async (text, expectQueueLabel = false) => {
    await click('textarea')
    await cdp.send('Input.insertText', { text })
    await wait(expectQueueLabel
      ? "document.querySelector('button.send.is-queue:not(:disabled)')?.getAttribute('aria-label') === '加入队列'"
      : "document.querySelector('button.send:not(:disabled)')")
    await click('button.send')
    await wait("document.querySelector('textarea')?.value === ''")
  }
  await wait('window.scry && document.querySelector("textarea")')
  const { runId } = await evaluate(`(async () => {
    const run = await window.scry.start({ providerId: 'codex', cwd: ${JSON.stringify(workspace)}, prompt: 'native composer stop-visible terminal-steer' })
    await window.scry.focusRun(run.runId)
    return run
  })()`)
  await wait("document.querySelector('button.run-status-stop:not(:disabled)')")
  // While busy without a draft the send key is the stop control. Wait for the run's visible reply,
  // which is emitted after its steer capability, so steering does not race the first trace batch.
  await wait("document.querySelector('button.send.run-status-stop')")
  await wait("document.body.textContent.includes('Visible reply: native composer stop-visible terminal-steer')")
  await send('steer-unknown', true)
  // The row arrives with the host's answer, which is one round-trip behind the accepted submit; the
  // steer control only exists once that row is rendered and nobody owns it.
  await wait("document.querySelector('.queue-item')", 30000)
  await wait("document.querySelector('.queue-steer:not(:disabled)')", 30000)
  await click('.queue-steer')
  // The host gives a silent steer QUEUED_STEER_TIMEOUT_MS (20s) before it records an unknown
  // receipt, so this wait has to outlast that deadline rather than the default 10s.
  await wait("document.querySelector('.queue-item.is-steer-unknown')", 30000)
  // The row identifies a queued run. Each steer attempt has its own message ID,
  // which the host still exposes on that row until the user removes it.
  const queuedRunId = await evaluate("document.querySelector('.queue-item.is-steer-unknown').dataset.motionKey")
  assert.ok(queuedRunId, 'the unresolved row must identify its queued run')
  const inputs = () => readFileSync(conversationInputs, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  const source = inputs().find(item => !item.operation && item.runId === runId)
  assert.ok(source?.sessionId, 'the original run must identify its Provider session')
  const request = { sessionId: source.sessionId, providerId: source.providerId, agentProfileId: source.agentProfileId, cwd: source.cwd }
  const queue = await evaluate(`window.scry.hostQueue(${JSON.stringify(request)})`)
  assert.equal(queue.resolved, true)
  const queued = queue.entries.find(item => item.runId === queuedRunId)
  assert.equal(queued?.steerState, 'unknown')
  assert.equal(queued.steerEvidence?.status, 'unknown')
  const messageId = queued.steerEvidence.messageId
  assert.ok(messageId)
  // D1: the host has recorded the outcome, so the user may delete the entry. Deleting refuses to
  // retract or resend it, and the button says so — that is the guard, not a disabled control.
  assert.equal(await evaluate("document.querySelector('.queue-remove:not(:disabled)') !== null"), true, 'a settled unknown receipt stays deletable')
  assert.match(await evaluate("document.querySelector('.queue-remove').title"), /不会撤回或重发/)
  await click('button.run-status-stop')
  await wait("!document.querySelector('button.run-status-stop')")
  assert.equal(await evaluate("document.querySelectorAll('.queue-item').length"), 1, 'stopping the run must keep the unresolved entry')
  assert.match(await evaluate("document.querySelector('.queue-item').textContent"), /回执未知/)
  assert.match(await evaluate("document.querySelector('.queue-remove').title"), /不会撤回或重发/)
  await send('after-terminal-steer')
  await wait("document.querySelectorAll('.queue-item').length === 2")
  // The Provider writes its input when the host dispatches the entry, which happens after the queue
  // view empties. Waiting for the record keeps the exact counts below instead of racing the dispatch.
  const waitForInput = async (matches, deadlineMs = 20000) => {
    const deadline = Date.now() + deadlineMs
    while (Date.now() < deadline) {
      if (inputs().some(matches)) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('the dispatched entry never reached the Provider')
  }
  // The head is unresolved, so nothing behind it may reach the Provider yet.
  assert.equal(inputs().filter(item => !item.operation && item.prompt === 'after-terminal-steer').length, 0,
    'unknown head still blocks automatic dispatch')
  await click('.queue-remove')
  await wait("document.querySelectorAll('.queue-item').length === 0 && !document.querySelector('button.run-status-stop')")
  // Deleting the head is what lets the entry behind it dispatch, and that is where the record appears.
  await waitForInput((item) => item.prompt === 'after-terminal-steer')
  const receiptSelector = `[data-run-id="${runId}"] .steer-evidence[data-steer-message-id="${messageId}"]`
  await wait(`document.querySelector(${JSON.stringify(receiptSelector)})?.textContent.includes('结果未知')`)
  const recordedInputs = inputs()
  assert.equal(recordedInputs.filter(item => item.operation === 'steer' && item.prompt === 'steer-unknown').length, 1)
  assert.equal(recordedInputs.filter(item => !item.operation && item.prompt === 'steer-unknown').length, 0, 'dismissal must not replay the unknown message')
  assert.equal(recordedInputs.filter(item => !item.operation && item.prompt === 'after-terminal-steer').length, 1, 'the next queued message must really reach the Provider once')
  const archiveRoot = join(userDataDir, 'trace-archive-turns-v1')
  const turns = readdirSync(archiveRoot, { recursive: true }).filter(name => /^turn-.*\.json$/.test(basename(name)))
    .flatMap(name => JSON.parse(readFileSync(join(archiveRoot, name), 'utf8')).turns)
  const turn = turns.find(item => item.runId === runId)
  assert.equal(turn?.done, true)
  const receipts = turn.items.filter(item => item.steer?.messageId === messageId)
  assert.equal(receipts.at(-1)?.steer.status, 'unknown', 'dismissal must preserve the durable unknown receipt')
  cdp.close()
  console.log(JSON.stringify({ productionApp: true, activeUnknownProtected: true, terminalDismissal: true,
    unknownNotReplayed: true, subsequentPromptDispatchedOnce: true, unknownReceiptPersisted: true }))
}
