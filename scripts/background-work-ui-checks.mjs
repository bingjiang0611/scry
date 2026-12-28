// Production components in sandboxed Electron; synthetic events, no live Provider or user data.
export async function exercise() {
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const wait = async (predicate) => {
    const deadline = performance.now() + 5000
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error(`Timed out: ${predicate}`)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
  }
  const click = (selector) => document.querySelector(selector).click()
  const status = () => document.querySelector('.turn-live-status-label')?.textContent
  await wait(() => document.querySelector('#new-run'))
  click('#new-run')
  await wait(() => status() === '等待后台任务')
  check(!document.querySelector('.skeleton'), 'Background wait still shows generation skeleton')
  check(!document.querySelector('.who .running .spin'), 'Background wait still shows the generation ring')
  check(!document.querySelector('.model-text.streaming'), 'Background wait still shows streaming cursor')
  check(document.querySelectorAll('.background-work-task').length === 2, 'Missing observed tasks')
  const panel = document.querySelector('.background-work-panel')
  // The approved design uses two-row cards rather than the old single-line list.
  for (const card of panel.querySelectorAll('.background-work-task')) {
    const height = card.getBoundingClientRect().height
    check(height <= (innerWidth > 600 ? 80 : 110), `Two-row task card is not compact: ${height}px`)
  }
  check(!panel.innerText.includes('启动回执') && !panel.innerText.includes('清单'), 'Technical evidence is visible by default')
  const details = panel.querySelector('details')
  details.querySelector('summary').click()
  await wait(() => details.open)
  check(details.querySelectorAll('dt').length === 2 && details.innerText.includes('回执时间'), 'Expanded details must contain only task ID and receipt time')
  details.querySelector('summary').click()
  await wait(() => !details.open)
  const input = document.querySelector('textarea')
  const taskStop = document.querySelector('[aria-label="停止任务 a"]')
  taskStop.scrollIntoView({ block: 'center' })
  const box = taskStop.getBoundingClientRect()
  check(box.left >= 0 && box.right <= innerWidth + 1, 'Long task description pushed stop control out of viewport')
  const countBefore = Number(document.querySelector('#fixture').dataset.stops)
  taskStop.click()
  await wait(() => taskStop.disabled)
  await wait(() => Number(document.querySelector('#fixture').dataset.stops) === countBefore + 1)
  taskStop.click()
  check(Number(document.querySelector('#fixture').dataset.stops) === countBefore + 1, 'Stop request replayed')
  check(document.querySelectorAll('.background-work-task').length === 2, 'Acknowledgment incorrectly removed task')
  check(!document.querySelector('[aria-label="停止任务 b"]').disabled, 'Stopping task a disabled unrelated task b')
  click('#quiet')
  await wait(() => status() === '后台状态待确认')
  check(document.querySelector('.background-work-panel').textContent.includes('不代表失败') || document.querySelector('.run-status-hint').textContent.includes('不代表失败'), 'Silence shown as failure')
  check(document.querySelector('textarea') === input, 'Status change remounted input')
  click('#terminal-a')
  await wait(() => document.querySelectorAll('.background-work-task').length === 1)
  check(document.querySelector('[aria-label="停止任务 b"]'), 'Wrong task removed')
  click('#resume')
  // Generation is shown by the header's running ring; the answer placeholder only
  // stands in before the first output, so it is not the generation signal here.
  await wait(() => status() === '运行中' && document.querySelector('.who .running .spin'))
  const wholeBefore = Number(document.querySelector('#fixture').dataset.wholeStops)
  click('.run-status-stop')
  await wait(() => Number(document.querySelector('#fixture').dataset.wholeStops) === wholeBefore + 1)
  check(document.querySelector('.run-status-stop').textContent.includes('停止本轮') || document.querySelector('.run-status-stop').getAttribute('aria-label') === '停止本轮', 'Whole-run stop scope is ambiguous')
  click('#done')
  await wait(() => !document.querySelector('.turn-live-status'))
  check(!document.querySelector('.background-work-panel'), 'Archived turn still exposes live task controls')
  click('#new-run')
  await wait(() => document.querySelector('[aria-label="停止任务 a"]'))
  check(!document.querySelector('[aria-label="停止任务 a"]').disabled, 'New run inherited stale stop state')
  click('#unsupported')
  await wait(() => !document.querySelector('[aria-label="停止任务 a"]'))
  const unsupported = document.querySelector('.background-work-panel')
  check(!unsupported.innerText.includes('未验证'), 'Unavailable-control explanation is still permanently visible')
  unsupported.querySelector('summary').click()
  await wait(() => unsupported.querySelector('details').open)
  check(unsupported.querySelector('details').querySelectorAll('dt').length === 2, 'Task details contain more than ID and receipt time')
  unsupported.querySelector('summary').click()
  await wait(() => !unsupported.querySelector('details').open)
  click('#pi-wait')
  await wait(() => status() === '等待子 Agent')
  check(document.querySelector('.background-work-name').textContent === 'worker', 'Pi child identity missing')
  check(!document.querySelector('[aria-label="停止任务 child"]'), 'Pi exposes unsupported child stop')
  check(!document.querySelector('.skeleton'), 'Pi waiting looks like model generation')
  document.querySelector('.background-work-details summary').click()
  await wait(() => document.querySelector('.background-work-details').open)
  check(!document.querySelector('.background-work-panel').innerText.includes('不可单独停止'), 'Pi still shows the removed capability explanation')
  click('#resume')
  await wait(() => status() === '运行中')
  click('#done')
  await wait(() => !document.querySelector('.turn-live-status'))
  const piDone = document.querySelector('.background-work-panel')
  check(piDone, 'Pi child task card disappeared when only the main turn finished')
  check(piDone.querySelector('.background-work-name').textContent === 'worker', 'Pi child identity changed after turn completion')
  check(piDone.querySelector('.background-work-state').textContent === '等待结果', 'Pi child task no longer reports its observed waiting state')
  check(!piDone.querySelector('button'), 'Pi task exposed a stop control after the main turn completed')
  click('#rotom-run')
  await wait(() => status() === '等待子 Agent')
  check(document.querySelector('.background-work-provider').textContent === 'Rotom', 'Rotom Provider attribution missing')
  check(document.querySelector('.background-work-state').textContent === '运行中', 'Running Rotom subtask is not reported as running')
  check(!document.querySelector('.background-work-panel').innerText.includes('等待结果'), 'Running subtask was shown as waiting for a result')
  return { compactDisclosure: true, viewport: [innerWidth, innerHeight], waitingWithoutSkeleton: true, stopAcknowledgmentNotTerminal: true, targetedStop: true, quietNotFailure: true, resumeAndArchive: true, unknownVersion: true, piWaitAndResume: true, rotomRunning: true }
}

export async function exerciseCompactCard(win) {
  const evaluate = (fn) => win.webContents.executeJavaScript(`(${fn.toString()})()`)
  const settle = () => evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const click = async (selector) => {
    const point = await win.webContents.executeJavaScript(`(async () => {
      const target = document.querySelector(${JSON.stringify(selector)})
      if (!target) throw new Error('Missing native input target')
      target.scrollIntoView({ block: 'center' })
      await new Promise(resolve => requestAnimationFrame(resolve))
      const rect = target.getBoundingClientRect()
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2)
      if (!target.contains(document.elementFromPoint(x, y))) throw new Error('Native input target is obscured')
      return { x, y }
    })()`)
    win.webContents.focus()
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point })
    win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    await settle()
  }
  const check = (ok, message) => { if (!ok) throw new Error(`Compact task card: ${message}`) }
  await click('#new-run')
  const longName = await evaluate(() => {
    const name = document.querySelector('.background-work-name')
    return { truncated: name.scrollWidth > name.clientWidth, overflow: getComputedStyle(name).textOverflow }
  })
  check(longName.truncated && longName.overflow === 'ellipsis', 'Long task name does not truncate safely')
  const stopSnapshot = () => evaluate(() => ({
    calls: Number(document.querySelector('#fixture').dataset.stops),
    disabled: document.querySelector('[aria-label="停止任务 a"]').disabled,
    status: document.querySelector('.background-work-state').textContent
  }))
  const stopsBefore = (await stopSnapshot()).calls
  await click('[aria-label="停止任务 a"]')
  const stopped = await stopSnapshot()
  check(stopped.calls === stopsBefore + 1 && stopped.disabled && stopped.status === '已请求停止', 'Native targeted stop lost its acknowledgment boundary')
  await click('#new-run')
  await click('#stop-rejected')
  await click('[aria-label="停止任务 a"]')
  const rejected = await stopSnapshot()
  check(!rejected.disabled && rejected.status === '停止请求被拒绝', 'An explicit rejection incorrectly locked out a new stop request')
  await click('[aria-label="停止任务 a"]')
  check((await stopSnapshot()).calls === rejected.calls + 1, 'Explicit rejection did not allow a subsequent user request')
  await click('#new-run')
  await click('#stop-throws')
  await click('[aria-label="停止任务 a"]')
  const unknown = await stopSnapshot()
  check(unknown.disabled && unknown.status === '停止待确认', 'Rejected transport promise did not preserve the unknown stop boundary')
  await click('[aria-label="停止任务 a"]')
  check((await stopSnapshot()).calls === unknown.calls, 'Unknown stop result permitted a repeated write')
  await click('#pi-wait')
  const compact = await evaluate(() => {
    const panel = document.querySelector('.background-work-panel')
    return {
      text: panel.innerText,
      status: panel.querySelector('.background-work-state').textContent,
      provider: panel.querySelector('.background-work-provider').textContent,
      age: panel.querySelector('.background-work-age')?.textContent,
      detailsClosed: !panel.querySelector('details').open,
      unsupportedButton: !!panel.querySelector('button')
    }
  })
  check(compact.status === '等待结果' && compact.provider === 'Pi' && compact.detailsClosed && !compact.unsupportedButton, 'Pi identity, state or supported controls are incorrect')
  check(compact.age === '已观测 <1m', 'Freshly received task did not show its observation age immediately')
  for (const removed of ['不可单独停止', '计时依据', '状态依据', '停止限制', '观测范围']) {
    check(!compact.text.includes(removed), `Removed copy is still visible: ${removed}`)
  }
  await click('.background-work-details summary')
  const opened = await evaluate(() => ({
    open: document.querySelector('.background-work-details').open,
    fields: [...document.querySelectorAll('.background-work-evidence dt')].map(node => node.textContent),
    id: document.querySelector('.background-work-evidence code').textContent
  }))
  check(opened.open && JSON.stringify(opened.fields) === JSON.stringify(['任务 ID', '回执时间']) && opened.id === 'child', 'Native disclosure did not expose exactly the requested evidence')
  check(await evaluate(() => document.activeElement === document.querySelector('.background-work-details summary')), 'Native disclosure click did not focus its summary')
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await settle()
  check(await evaluate(() => !document.querySelector('.background-work-details').open), 'Keyboard Enter did not collapse the focused disclosure')
  const colors = []
  for (const theme of ['light', 'dark']) {
    await win.webContents.executeJavaScript(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    win.setSize(640, 700)
    await settle()
    const layout = await evaluate(async () => {
      const card = document.querySelector('.background-work-task')
      const header = card.querySelector('.background-work-head')
      // Under reduced motion the card inherits an animated color from its
      // turn. Two frames can still show the previous theme or a blend.
      const transitions = document.getAnimations().filter(animation =>
        animation instanceof CSSTransition && animation.effect?.target?.contains(card) &&
        ['color', 'background-color'].includes(animation.transitionProperty))
      await Promise.all(transitions.map(animation => animation.finished))
      return {
        surface: getComputedStyle(document.body).backgroundColor,
        foreground: getComputedStyle(card).color,
        overflow: card.scrollWidth > card.clientWidth || header.scrollWidth > header.clientWidth,
        focus: document.activeElement === card.querySelector('summary')
      }
    })
    check(!layout.overflow && layout.focus, `${theme} narrow card overflows or lost keyboard focus`)
    colors.push(layout)
  }
  check(colors[0].surface !== colors[1].surface && colors[0].foreground !== colors[1].foreground,
    `Light and dark themes did not use distinct project surfaces: ${JSON.stringify(colors)}`)
  win.setSize(960, 800)
  await settle()
  return { nativeDisclosure: true, keyboardCollapse: true, nativeTargetedStop: true, rejectionAllowsUserRetry: true, transportUnknownLocked: true, piUnavailableControlHidden: true, onlyIdAndReceipt: true, longNameEllipsis: true, narrowThemes: ['light', 'dark'] }
}

export async function exerciseClock() {
  const check = (ok, message) => { if (!ok) throw new Error(`Chat clock: ${message}`) }
  const wait = async (predicate) => {
    const deadline = performance.now() + 5000
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error(`Chat clock timed out: ${predicate}`)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
  }
  const elapsed = () => document.querySelector('.run-status-elapsed')?.textContent
  const clock = window.chatClock
  await wait(() => elapsed() === '00:00' && clock.timers === 1)
  const input = document.querySelector('textarea')
  input.focus()
  input.setSelectionRange(1, 3)
  const reads = clock.turnReads
  clock.advance(1000)
  await wait(() => elapsed() === '00:01')
  check(clock.turnReads === reads, `timer re-read transcript: ${reads} -> ${clock.turnReads}`)
  check(document.activeElement === input && input.selectionStart === 1 && input.selectionEnd === 3, 'tick changed composer focus/selection')
  clock.visibility('hidden')
  check(clock.timers === 0, 'hidden page kept a clock timer')
  clock.advance(60_000)
  check(elapsed() === '00:01', 'hidden clock still refreshed')
  clock.visibility('visible')
  await wait(() => elapsed() === '01:01')
  check(clock.timers === 1 && clock.turnReads === reads, 'visibility recovery restarted transcript work or duplicate timers')
  document.querySelector('#new-run').click()
  await wait(() => elapsed() === '00:00' && clock.timers === 1)
  clock.advance(2000)
  await wait(() => elapsed() === '00:02')
  document.querySelector('#unknown-start').click()
  await wait(() => !elapsed() && clock.timers === 0)
  check(document.querySelector('.turn-live-status'), 'missing timestamp hid the running status')
  document.querySelector('#new-run').click()
  await wait(() => elapsed() === '00:00' && clock.timers === 1)
  document.querySelector('#done').click()
  await wait(() => !document.querySelector('.turn-live-status') && clock.timers === 0)
  clock.visibility('hidden')
  clock.visibility('visible')
  check(clock.timers === 0, 'unmounted clock leaked a visibility listener')
  return { transcriptReadsPerTick: 0, focusPreserved: true, hiddenPaused: true, wallTimeRecovery: true, runSwitch: true, unknownTimestamp: true, terminalCleanup: true }
}

export async function exerciseRecovery(scenario) {
  const check = (ok, message) => { if (!ok) throw new Error(`${scenario}: ${message}`) }
  const tick = () => new Promise((resolve) => requestAnimationFrame(resolve))
  const state = () => document.querySelector('#recovery')?.dataset
  const wait = async (predicate) => {
    const deadline = performance.now() + 5000
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error(`${scenario}: timed out: ${predicate}`)
      await tick()
    }
  }
  const click = (selector) => document.querySelector(selector).click()
  await wait(() => state()?.restoring === 'false' && state().run === 'recovery')
  if (scenario === 'batch') {
    click('#trace-batch')
    await wait(() => state().items === 'waiting,batch-a,batch-b')
    check(state().items === 'waiting,batch-a,batch-b', 'Trace batch lost FIFO order or an event')
  } else if (scenario === 'qoder-inactive-tasks') {
    click('#sidebar-event')
    await wait(() => state().sidebarPhase === 'working')
    click('#sidebar-inactive-tasks')
    await wait(() => state().sidebarPhase === 'none' && state().sidebarTasks === '')
    check(state().sidebarProvider === 'none', 'Inactive Qoder snapshot left work behind')
    click('#sidebar-old')
    await tick()
    check(state().sidebarPhase === 'none', 'Stale event restored inactive Qoder work')
  } else if (scenario === 'qoder-done-late' || scenario === 'qoder-error-late') {
    click('#sidebar-event')
    await wait(() => state().sidebarPhase === 'working')
    click(scenario === 'qoder-done-late' ? '#finish-done' : '#finish-error')
    await wait(() => state().sidebarPhase === 'none')
    click('#sidebar-event')
    await tick()
    await tick()
    check(state().sidebarPhase === 'none' && state().sidebarTasks === '', 'Late Qoder event restored terminal work')
  } else if (scenario === 'pi-done' || scenario === 'pi-error') {
    click('#sidebar-pi')
    await wait(() => state().sidebarPhase === 'waiting' && state().sidebarTasks === 'child')
    click(scenario === 'pi-done' ? '#finish-done' : '#finish-error')
    await tick()
    await tick()
    check(state().sidebarPhase === 'waiting' && state().sidebarTasks === 'child' && state().sidebarProvider === 'pi', 'finish removed Pi work with surviving tasks')
    click('#sidebar-pi-task')
    await wait(() => state().sidebarPhase === 'working' && state().sidebarTasks === 'child,child2')
    click('#sidebar-pi-release')
    await wait(() => state().sidebarPhase === 'none' && state().sidebarTasks === '')
    click('#sidebar-old')
    await tick()
    check(state().sidebarPhase === 'none' && state().sidebarTasks === '', 'Pi release event did not clear work or stale event restored it')
  } else if (scenario === 'pi-inactive') {
    click('#sidebar-pi')
    await wait(() => state().sidebarPhase === 'waiting' && state().sidebarTasks === 'child')
    click('#sidebar-pi-inactive')
    await wait(() => state().sidebarPhase === 'inactive' && state().sidebarTasks === 'child')
    check(state().sidebarProvider === 'pi', 'Pi inactive snapshot lost provider identity')
    click('#sidebar-pi-release')
    await wait(() => state().sidebarPhase === 'none' && state().sidebarTasks === '')
  } else if (scenario.startsWith('sidebar-')) {
    click('#sidebar-event')
    await wait(() => state().sidebarPhase === 'working')
    if (scenario !== 'sidebar-delta') {
      click(scenario === 'sidebar-done' ? '#finish-done' : '#finish-error')
      await wait(() => state().sidebarPhase === 'none')
    }
    click('#sidebar-hydrate')
    click('#sidebar-old')
    await tick()
    check(state().sidebarPhase === (scenario === 'sidebar-delta' ? 'working' : 'none'), 'Stale hydration/event overwrote live state')
    click('#sidebar-inactive')
    await wait(() => state().sidebarPhase === 'none')
    click('#sidebar-old')
    click('#sidebar-event')
    await tick()
    check(state().sidebarPhase === 'none', 'Late snapshot reopened inactive/terminal state')
  } else {
    click('#begin-recovery')
    if (scenario === 'done' || scenario === 'error') {
      click(scenario === 'done' ? '#finish-done' : '#finish-error')
      await wait(() => state().done === 'true')
      click('#resolve-first')
      await wait(() => state().acks === '1')
      check(state().done === 'true' && state().busy === 'false', 'Snapshot reopened completed turn/composer')
      if (scenario === 'error') check(state().error === 'transport lost', 'Snapshot erased terminal error')
    } else if (scenario === 'reverse') {
      click('#server-new')
      click('#begin-recovery')
      click('#resolve-last')
      await wait(() => state().phase === 'working' && state().acks === '1')
      click('#resolve-first')
      await tick()
      check(state().phase === 'working' && state().acks === '1', `Older recovery overwrote or acknowledged newer state: ${JSON.stringify({ ...state() })}`)
    } else {
      click('#switch-focus')
      await wait(() => state().run === 'other')
      click('#resolve-first')
      await tick()
      check(state().run === 'other' && !state().acks, 'Previous focus recovery was applied/acknowledged')
    }
  }
  return { scenario, passed: true }
}
