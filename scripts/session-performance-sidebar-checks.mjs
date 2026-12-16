export async function exerciseSidebarPerformance({ webContents, pointer, read, wait, click, remotePollControl = false }) {
  const check = (value, message) => { if (!value) throw new Error(`Sidebar performance: ${message}`) }
  if (remotePollControl) await wait(`Number(document.body.dataset.remoteProbePublication) >= 2`)
  const initialPublications = remotePollControl ? await read('Number(document.body.dataset.remotePublications)') : 0
  const initialRenders = await read('Number(document.body.dataset.sidebarRenders)')
  for (let index = 1; index <= 20; index++) {
    await click('#stream')
    await wait(`document.querySelector('#stream').textContent === 'Stream ${index}'`)
    if (remotePollControl && index === 10) {
      // Wait for an actual production 3000ms poll receipt, not a sleep or retry.
      await wait(`Number(document.body.dataset.remotePublications) > ${initialPublications} && document.body.dataset.remoteProbePublication === document.body.dataset.remotePublications`)
      await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      console.log('SCRY_REMOTE_POLL_RECEIPT=' + JSON.stringify(await read(`({
        stream: document.querySelector('#stream').textContent,
        publications: Number(document.body.dataset.remotePublications) - ${initialPublications},
        sidebarRenders: Number(document.body.dataset.sidebarRenders) - ${initialRenders},
        error: document.body.dataset.remoteProbeError
      })`)))
    }
  }
  const streamRenders = await read('Number(document.body.dataset.sidebarRenders)') - initialRenders
  console.log('SCRY_SIDEBAR_STREAM_WORK=' + JSON.stringify({ streamCommits: 20, historicalSessions: 277, sidebarStreamRenders: streamRenders }))
  if (streamRenders !== 0) throw new Error(`Streaming rerendered Sidebar ${streamRenders} times`)
  await click('.sb-sess')
  await wait(`document.body.dataset.pickedTick === '20'`)
  const rowRendersBeforePick = await read('Number(document.body.dataset.sessionRowRenders)')
  await click('.sb-sess-row:nth-child(2) .sb-sess')
  await wait(`document.querySelector('.sb-sess-row:nth-child(2) .sb-sess').getAttribute('aria-current') === 'true'`)
  const selectionRowRenders = await read('Number(document.body.dataset.sessionRowRenders)') - rowRendersBeforePick
  const rowRendersBeforeHover = await read('Number(document.body.dataset.sessionRowRenders)')
  const hoverPoint = await read(`(${pointer.toString()})('.sb-sess-row:nth-child(3) .sb-sess', { timeoutMs: 8000, scroll: false })`)
  webContents.sendInputEvent({ type: 'mouseMove', ...hoverPoint })
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 2'`)
  const hoverRowRenders = await read('Number(document.body.dataset.sessionRowRenders)') - rowRendersBeforeHover
  console.log('SCRY_SIDEBAR_ROW_WORK=' + JSON.stringify({ selectionRowRenders, hoverRowRenders }))
  if (selectionRowRenders > 8 || hoverRowRenders > 8) throw new Error('Unrelated session rows rerendered: ' + JSON.stringify({ selectionRowRenders, hoverRowRenders }))
  if (await read(`document.querySelectorAll('.session-hover-card').length`) !== 1) throw new Error('Multiple session hover cards opened')
  webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await wait(`document.querySelector('.session-hover-card') == null`)
  // A focused card is open before ownership transfers to a different hovered row.
  await read(`document.querySelector('.sb-sess-row:nth-child(4) .sb-sess').focus()`)
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 3'`)
  const transferPoint = await read(`(${pointer.toString()})('.sb-sess-row:nth-child(6) .sb-sess', { timeoutMs: 8000, scroll: false })`)
  webContents.sendInputEvent({ type: 'mouseMove', ...transferPoint })
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 5'`)
  if (await read(`document.querySelectorAll('.session-hover-card').length`) !== 1) throw new Error('Ownership transfer retained a stale card')
  // Pending pointer-open must be cancelled when keyboard focus claims another row.
  webContents.sendInputEvent({ type: 'mouseMove', ...hoverPoint })
  await wait(`document.querySelector('.sb-sess-row:nth-child(3) .sb-sess').matches(':hover')`)
  await read(`document.querySelector('.sb-sess-row:nth-child(5) .sb-sess').focus()`)
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 4'`)
  await read(`new Promise(resolve => {
    const until = performance.now() + 400;
    const check = () => performance.now() >= until ? resolve() : requestAnimationFrame(check);
    requestAnimationFrame(check);
  })`)
  if (!await read(`document.querySelectorAll('.session-hover-card').length === 1 && document.querySelector('.session-hover-heading strong')?.textContent === 'Question 4'`)) throw new Error('A cancelled pending hover reopened')
  await read(`(() => { globalThis.originalDateNow = Date.now; Date.now = () => globalThis.originalDateNow() + 31 * 24 * 60 * 60 * 1000; })()`)
  await read(`document.querySelector('.sb-sess-row:nth-child(6) .sb-sess').focus()`)
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 5'`)
  if (!await read(`document.querySelector('.sb-sess-row:nth-child(6) .sb-sesstime').textContent === document.querySelector('.session-hover-age').textContent`)) throw new Error('Memoized row age disagrees with its tooltip after idle time')
  await read(`(() => { Date.now = globalThis.originalDateNow; delete globalThis.originalDateNow; })()`)
  // Collapsing the project unmounts the owner. Reopening must not resurrect its card.
  await click('.sb-proj-head')
  await wait(`document.querySelector('.sb-sess') == null && document.querySelector('.session-hover-card') == null`)
  await click('.sb-proj-head')
  await wait(`document.querySelectorAll('.sb-sess').length === 277`)
  await read(`document.querySelector('.sb-sess-row:nth-child(7) .sb-sess').focus()`)
  await wait(`document.querySelector('.session-hover-heading strong')?.textContent === 'Question 6' && document.querySelectorAll('.session-hover-card').length === 1`)
  // Exercise both motion modes explicitly rather than inheriting the runner's OS preference.
  await webContents.debugger.attach('1.3')
  await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await wait(`!matchMedia('(prefers-reduced-motion: reduce)').matches`)
  await click('#running')
  await wait(`document.querySelectorAll('.sb-sess-row[data-live="true"]').length === 8`)
  await wait(`document.querySelectorAll('.sb-sess-row[data-active="true"] .sb-run-fx').length === 1 && document.querySelectorAll('.sb-sess-row:not([data-active="true"]) .sb-run-orb').length === 7`)
  const activeEffects = await read(`document.getAnimations().filter(animation => animation.playState === 'running' && animation.animationName?.startsWith('sb-run-') && animation.effect.target.matches('.sb-run-dust, .sb-run-wave')).length`)
  if (activeEffects !== 9) throw new Error(`Expected 7 orb waves and 2 particle layers, got ${activeEffects}`)
  const runningEffectThemes = await read(`(() => {
    const root = document.documentElement;
    const selected = document.querySelector('.sb-sess-row[data-active="true"] .sb-run-fx');
    const orbs = Array.from(document.querySelectorAll('.sb-sess-row:not([data-active="true"]) .sb-run-orb'));
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    root.append(probe);
    const originalTheme = root.getAttribute('data-theme');
    try {
      return ['dark', 'light'].map(theme => {
        root.setAttribute('data-theme', theme);
        const tone = getComputedStyle(probe).color;
        if (!getComputedStyle(root).getPropertyValue('--accent').trim()) {
          throw new Error(theme + ': product accent token is missing');
        }
        if (getComputedStyle(selected.querySelector('.sb-run-dust')).backgroundImage === 'none') {
          throw new Error(theme + ': selected run lost its particle rail');
        }
        for (const orb of orbs) {
          const style = getComputedStyle(orb);
          if (style.color !== tone || style.backgroundImage === 'none' || style.boxShadow === 'none' ||
              style.borderRadius !== '50%') {
            throw new Error(theme + ': background run orb does not use the product accent blue');
          }
        }
        return theme;
      });
    } finally {
      probe.remove();
      if (originalTheme === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', originalTheme);
    }
  })()`)
  await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  const waveTransform = await read(`getComputedStyle(document.querySelector('.sb-run-wave')).transform`)
  await wait(`getComputedStyle(document.querySelector('.sb-run-wave')).transform !== ${JSON.stringify(waveTransform)}`)
  // A background task can block while the run stays live. Prove the affected row moves
  // before the wait, shows a waiting state with no run effect during it, then moves again.
  const movingRow = index => `(() => {
    const row = document.querySelectorAll('.sb-sess-row[data-live="true"]')[${index}]
    if (!row) return { effects: false, moving: false }
    const effects = Boolean(row.querySelector('.sb-run-orb, .sb-run-fx'))
    const moving = row.getAnimations({ subtree: true }).some(animation =>
      animation.playState === 'running' &&
      animation.effect.getComputedTiming().endTime === Infinity &&
      animation.effect.target?.matches?.('.sb-run-wave, .sb-run-dust'))
    return { effects, moving, state: row.dataset.runState, label: row.querySelector('.sb-run-state')?.textContent }
  })()`
  const beforeWait = await read(movingRow(1))
  check(beforeWait.effects && beforeWait.moving && beforeWait.state === 'running', `Background row did not start moving: ${JSON.stringify(beforeWait)}`)
  await click('#background-wait')
  await wait(`(() => {
    const row = document.querySelectorAll('.sb-sess-row[data-live="true"]')[1]
    if (!row || row.dataset.runState !== 'waiting' || !row.querySelector('.sb-run-state[data-run-state="waiting"]')?.textContent.includes('等待')) return false
    if (row.querySelector('.sb-run-orb, .sb-run-fx')) return false
    return row.getAnimations({ subtree: true }).every(animation =>
      animation.playState !== 'running' || animation.effect.getComputedTiming().endTime !== Infinity)
  })()`)
  const duringWait = await read(movingRow(1))
  check(duringWait.state === 'waiting' && !duringWait.effects && !duringWait.moving && duringWait.label?.includes('等待'), `Background wait kept run effects: ${JSON.stringify(duringWait)}`)
  await click('#background-wait')
  await wait(`(() => {
    const row = document.querySelectorAll('.sb-sess-row[data-live="true"]')[1]
    return row?.dataset.runState === 'running' && row.dataset.active === 'true' &&
      Boolean(row.querySelector('.sb-run-fx .sb-run-dust')) && !row.querySelector('.sb-run-orb') &&
      row.getAnimations({ subtree: true }).some(animation =>
        animation.playState === 'running' &&
        animation.effect.getComputedTiming().endTime === Infinity &&
        animation.effect.target?.matches?.('.sb-run-wave, .sb-run-dust'))
  })()`)
  const afterWait = await read(movingRow(1))
  check(afterWait.effects && afterWait.moving && afterWait.state === 'running', `Background row did not resume after the wait: ${JSON.stringify(afterWait)}`)
  try {
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await wait(`matchMedia('(prefers-reduced-motion: reduce)').matches && Array.from(document.querySelectorAll('.sb-run-fx, .sb-run-orb')).every(node => node.getAnimations({ subtree: true }).every(animation => animation.playState !== 'running' || animation.effect.getComputedTiming().endTime !== Infinity))`)
  } finally {
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
    webContents.debugger.detach()
  }
  await click('#running')
  await wait(`document.querySelectorAll('.sb-sess-row[data-live="true"]').length === 0 && document.querySelectorAll('.sb-run-orb, .sb-run-fx').length === 0`)
  await click('#running')
  await wait(`document.querySelectorAll('.sb-sess-row[data-live="true"]').length === 8`)

  return { historicalSessions: 277, streamCommits: 20, sidebarStreamRenders: streamRenders,
    selectionRowRenders, hoverRowRenders, singleHoverOwner: true, hoverEscapeDismissed: true,
    keyboardHoverOwnership: true, pendingHoverCancelled: true, hoverOwnerUnmounted: true, relativeAgeRefreshed: true,
    latestCallbackState: 20, runningIndicators: 8, animatedRunEffects: activeEffects, runningEffectThemes,
    backgroundWaiting: true, reducedMotion: true, completedIndicatorsRemoved: true }
}
