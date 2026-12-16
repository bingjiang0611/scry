// Real-React checks for the restart offer. The fixture page drives the production
// useRestartContinue hook and RestartNoteRow; this module only sends trusted clicks and releases
// host answers, so the assertions are about what a user can see and do, not hook internals.
export const hostQueueRestartScenarios = [
  'refusal',
  'double-press',
  'late-note',
  'late-press',
  'indeterminate',
  'consumed',
  'switch-clears'
]

export async function exerciseHostQueueRestart(contents, scenario) {
  const read = (expression) => contents.executeJavaScript(expression)
  const wait = async (expression) => {
    const deadline = Date.now() + 5000
    while (!await read(expression)) {
      if (Date.now() > deadline) throw new Error(`${scenario}: timed out: ${expression}; ${await read('document.body.innerText')}`)
      await read('new Promise(resolve => requestAnimationFrame(resolve))')
    }
  }
  const click = async (selector) => {
    const point = await read(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) throw new Error('Missing restart control: ' + ${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'center' });
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      if (!node.contains(document.elementFromPoint(x, y))) throw new Error('Restart control obscured: ' + ${JSON.stringify(selector)});
      return { x, y };
    })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const raf = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const counts = () => read('window.__hostQueueRestart.counts()')
  const notes = (sessionId) => `window.__hostQueueRestart.counts().notes.filter(id => id === ${JSON.stringify(sessionId)}).length`
  const presses = (sessionId) => `window.__hostQueueRestart.counts().presses.filter(id => id === ${JSON.stringify(sessionId)}).length`
  const resolveNote = (sessionId, answer) => read(`window.__hostQueueRestart.resolveNote(${JSON.stringify(sessionId)}, ${JSON.stringify(answer)})`)
  const resolvePress = (sessionId, answer) => read(`window.__hostQueueRestart.resolvePress(${JSON.stringify(sessionId)}, ${JSON.stringify(answer)})`)
  const check = (condition, message) => { if (!condition) throw new Error(`${scenario}: ${message}`) }

  const continueButton = () => read(`(() => {
    const node = document.querySelector('#restart-note button');
    return node ? { text: node.textContent, disabled: node.disabled, visible: node.getBoundingClientRect().height > 0 } : null;
  })()`)
  const alert = () => read(`(() => {
    const node = document.querySelector('#restart-note [role="alert"]');
    return node ? { text: node.textContent, visible: node.getBoundingClientRect().height > 0 } : null;
  })()`)
  const rowVisible = () => read(`(() => {
    const node = document.querySelector('#restart-note .prompt-queue');
    return node !== null && node.getBoundingClientRect().height > 0;
  })()`)
  const openA = async () => {
    await wait(`${notes('restart-session-a')} === 1`)
    await resolveNote('restart-session-a', { resolved: true, pending: true })
    await wait(`document.querySelector('#restart-note button')?.textContent === '继续'`)
    const button = await continueButton()
    check(button?.visible === true && button.disabled === false, 'the held note must offer a visible, enabled 继续')
  }
  const pressOnce = async () => {
    await click('#restart-note button')
    await wait(`${presses('restart-session-a')} === 1`)
  }

  // Both copy strings are the user-visible contract from RESTART_NOTE_COPY.
  const refused = (reason) => `没能继续：${reason}`
  const consumedCopy = '这条重启提示已经用过了，不会再发一次'

  if (scenario === 'refusal' || scenario === 'double-press') {
    await openA()
    await pressOnce()
    // The second and third clicks arrive while the first press is still unanswered.
    await click('#restart-note button')
    await click('#restart-note button')
    await wait(`document.querySelector('#restart-note button')?.textContent === '正在继续'`)
    const pressing = await continueButton()
    check(pressing?.disabled === true, 'the press must be disabled while it is in flight')
    check((await counts()).presses.length === 1, 'repeated clicks must not send a second continue')
    if (scenario === 'double-press') {
      await resolvePress('restart-session-a', { ok: true })
      await wait(`document.querySelector('#restart-note .prompt-queue') === null`)
      check((await counts()).presses.length === 1, 'a completed press must stay single')
      return { scenario, singlePress: true, rowCleared: true }
    }
    await resolvePress('restart-session-a', { ok: false, reason: 'submit_rejected' })
    await wait(`document.querySelector('#restart-note [role="alert"]')?.textContent === ${JSON.stringify(refused('submit_rejected'))}`)
    const refusal = await alert()
    check(refusal?.visible === true, 'the refusal must be visible, not hidden with the offer')
    const retry = await continueButton()
    check(retry?.text === '继续' && retry.visible && !retry.disabled, 'a rejected submit keeps the note retryable')
    // A refetch is not newer evidence than the host's refusal, and must not erase it.
    await click('#refresh')
    await wait(`${notes('restart-session-a')} === 2`)
    await resolveNote('restart-session-a', { resolved: true, pending: true })
    await raf()
    const afterRefetch = await alert()
    check(afterRefetch?.text === refused('submit_rejected') && afterRefetch.visible, 'a refetch must not wipe the visible refusal')
    check((await continueButton())?.text === '继续', 'the note stays on offer after the refetch')
    check((await counts()).presses.length === 1, 'the refetch must not resend the continue')
    return { scenario, refusalVisible: true, singlePress: true, refetchKeepsRefusal: true }
  }

  if (scenario === 'late-note') {
    await wait(`${notes('restart-session-a')} === 1`)
    await click('#switch-b')
    await wait(`${notes('restart-session-b')} === 1`)
    await resolveNote('restart-session-b', { resolved: true, pending: true })
    await wait(`document.querySelector('#active-session')?.textContent === 'restart-session-b' && document.querySelector('#restart-note button')?.textContent === '继续'`)
    // Session A's read answers only after the user moved on.
    await resolveNote('restart-session-a', { resolved: true, pending: true })
    await raf()
    const button = await continueButton()
    check(button?.text === '继续' && button.visible, 'a late answer for the old session must not replace the current offer')
    check((await alert()) === null, 'a late answer must not attach an error to the current session')
    check((await counts()).notes.filter((id) => id === 'restart-session-a').length === 1, 'the old session must not be re-read')
    return { scenario, lateNoteIgnored: true, currentOfferKept: true }
  }

  if (scenario === 'late-press') {
    await openA()
    await pressOnce()
    await click('#switch-b')
    await wait(`${notes('restart-session-b')} === 1`)
    await resolveNote('restart-session-b', { resolved: true, pending: true })
    await wait(`document.querySelector('#restart-note button')?.textContent === '继续'`)
    // Session A's press answers only after the user moved on.
    await resolvePress('restart-session-a', { ok: true })
    await raf()
    const button = await continueButton()
    check(button?.text === '继续' && button.visible && !button.disabled, 'a late press answer must not clear the current offer')
    check((await alert()) === null, 'a late press answer must not attach an error to the current session')
    check((await counts()).presses.length === 1, 'a late press answer must not trigger another send')
    return { scenario, latePressIgnored: true, currentOfferKept: true }
  }

  if (scenario === 'indeterminate' || scenario === 'consumed') {
    await openA()
    await pressOnce()
    const reason = scenario === 'indeterminate' ? 'orchestration_write_indeterminate' : 'no_pending_note'
    const copy = scenario === 'indeterminate' ? refused(reason) : consumedCopy
    await resolvePress('restart-session-a', { ok: false, reason })
    await wait(`document.querySelector('#restart-note [role="alert"]')?.textContent === ${JSON.stringify(copy)}`)
    const refusal = await alert()
    check(refusal?.visible === true, 'an unknown write or consumed note must say why')
    check((await continueButton()) === null, 'an unknown write or consumed note must not offer a retry')
    // Refetching cannot turn an unknown write into a safe one.
    await click('#refresh')
    await wait(`${notes('restart-session-a')} === 2`)
    await resolveNote('restart-session-a', { resolved: true, pending: true })
    await raf()
    const afterRefetch = await alert()
    check(afterRefetch?.text === copy && afterRefetch.visible, 'a refetch must not hide the unknown outcome')
    check((await continueButton()) === null, 'a refetch must not restore the retry control')
    check((await counts()).presses.length === 1, 'an unknown write must never be resent')
    return { scenario, refusalVisible: true, noRetry: true, refetchKeepsUnknown: true }
  }

  if (scenario === 'switch-clears') {
    await openA()
    await pressOnce()
    await resolvePress('restart-session-a', { ok: false, reason: 'submit_rejected' })
    await wait(`document.querySelector('#restart-note [role="alert"]')?.textContent === ${JSON.stringify(refused('submit_rejected'))}`)
    await click('#switch-b')
    // Session B's read is still in flight: nothing from A may be shown meanwhile.
    await wait(`document.querySelector('#restart-note [role="alert"]') === null && document.querySelector('#restart-note .prompt-queue') === null`)
    await wait(`${notes('restart-session-b')} === 1`)
    check((await alert()) === null, 'the previous refusal must be dropped on switch')
    check((await continueButton()) === null, 'the previous offer must be dropped on switch')
    await resolveNote('restart-session-b', { resolved: true, pending: false })
    await raf()
    check((await rowVisible()) === false, 'a session with no held note must show no restart row')
    check((await counts()).presses.length === 1, 'switching sessions must not resend the previous press')
    return { scenario, switchClearsRefusal: true, noLeak: true }
  }

  throw new Error(`${scenario}: unknown restart scenario`)
}
