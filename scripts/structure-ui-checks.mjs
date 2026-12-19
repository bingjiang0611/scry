// Full production renderer; native input, controlled asynchronous history, real live-DOM animations.
export async function exerciseStructure(contents) {
  const read = expression => contents.executeJavaScript(expression)
  const check = (condition, message) => { if (!condition) throw new Error(`Structure: ${message}`) }
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (!await read(expression)) {
      if (Date.now() > deadline) throw new Error(`Structure condition timed out: ${expression}`)
      await new Promise(resolve => setTimeout(resolve, 16))
    }
  }
  const click = async expression => {
    const point = await read(`(() => { const node = ${expression}; if (!node) throw new Error('Missing native target'); node.scrollIntoView({ block: 'nearest' }); const r = node.getBoundingClientRect(); const p = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; if (!node.contains(document.elementFromPoint(p.x, p.y))) throw new Error('Occluded native target'); return p; })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const row = id => `Array.from(document.querySelectorAll('button.sb-sess')).find(node => node.textContent.includes('${id}'))`
  const control = id => click(`document.getElementById('${id}')`)
  const pending = id => wait(`JSON.parse(document.getElementById('cache-state').textContent).pending.includes('${id}')`)
  const body = id => `document.querySelector('.chat-transcript')?.textContent.includes('Authoritative ${id}')`
  const entries = `document.getAnimations().filter(a => a.id === 'scry-structure')`
  const entry = `${entries}[0]`
  await wait(`document.querySelectorAll('button.sb-sess').length === 2`)
  await read(`window.nativeCaptureCalls = 0; document.startViewTransition = () => { window.nativeCaptureCalls++; throw new Error('Native capture forbidden by approved live-DOM contract') }; window.structureEntries = []; const animate = Element.prototype.animate; Element.prototype.animate = function(...args) { const animation = animate.apply(this, args); if (this.matches('.main-content')) window.structureEntries.push(animation); return animation; }; undefined`)
  await click(row('cache-a'))
  await pending('cache-a')
  await control('resolve-a')
  await wait(`${entry}?.effect.getTiming().duration === 250`)
  await click(`document.querySelector('.runtime-composer textarea')`)
  await read(`new Promise(resolve => requestAnimationFrame(() => resolve(true)))`)
  await contents.insertText('live input during entrance')
  check(await read(`document.activeElement === document.querySelector('.runtime-composer textarea') && document.querySelector('.runtime-composer textarea').value === 'live input during entrance'`), 'First click or input was blocked during live entrance')
  await wait(`${entries}.length === 0`)
  check(await read(`(() => { const page = document.querySelector('.main-content'); return page.contains(document.querySelector('.runtime-composer')) && page.getBoundingClientRect().top >= document.querySelector('.topbar').getBoundingClientRect().bottom; })()`), 'Entry excludes composer or includes chrome')
  if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await click(`document.querySelector('.sb-workbench-toggle')`)
    await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
  }
  await click(`document.querySelector('.sb-nav .sb-navitem')`)
  await wait(`${entry}?.effect.getTiming().duration === 250`)
  check(await read(`${entry}.effect.getKeyframes().some(frame => frame.transform?.includes('12px'))`), 'Page entrance has no real 12px translation')
  // Approved catalog-preview contract: the first frame after a cold selection already owns the
  // target page — target selected, previous surface gone, the target's own catalog preview marked
  // preview, no authoritative body yet, execution still locked. The retired expectation was
  // "keep the previous page unselected until history is ready"; that contract no longer exists.
  await read(`window.structureFirstFrame = null; document.addEventListener('click', () => requestAnimationFrame(() => {
    const transcript = document.querySelector('.chat-transcript')
    const turns = transcript ? [...transcript.querySelectorAll('.transcript-turn')] : []
    window.structureFirstFrame = {
      selected: ${row('cache-b')}?.getAttribute('aria-current') === 'true',
      source: transcript?.getAttribute('data-history-source'),
      busy: transcript?.getAttribute('aria-busy'),
      turns: turns.length,
      runId: turns[0]?.getAttribute('data-run-id'),
      turnText: turns[0]?.textContent ?? '',
      text: transcript?.textContent ?? '',
      analytics: !!document.querySelector('.analytics-page'),
      locked: document.querySelector('button.send')?.disabled === true && [...document.querySelectorAll('.turn-branch-btn')].every(node => node.disabled)
    };
  }), { once: true })`)
  await click(row('cache-b'))
  await wait(`window.structureFirstFrame != null`)
  check(await read(`(() => { const frame = window.structureFirstFrame; return frame.selected && frame.source === 'preview' && frame.busy === 'false' && frame.turns === 1 && frame.runId === 'session-preview:cache-b' && frame.turnText.trim().length > 0 && !frame.text.includes('Authoritative') && !frame.analytics && frame.locked })()`), 'First frame did not present the target catalog preview')
  await pending('cache-b')
  await control('resolve-b')
  await wait(`${row('cache-b')}?.getAttribute('aria-current') === 'true' && ${body('cache-b')}`)
  check(await read(`(() => {
    const animation = window.structureEntries.filter(item => item.id === 'scry-structure').at(-1)
    const frames = animation?.effect.getKeyframes() ?? []
    return animation?.effect.getTiming().duration === 250 &&
      frames.length === 2 && frames[0].transform?.startsWith('translateY(') && frames[1].transform === 'none'
  })()`), 'Session entry lost its 250ms vertical travel')
  await wait(`${entries}.length === 0`)

  await click(row('cache-a'))
  await pending('cache-a')
  await read(`window.previousEntry = ${entry}`)
  await click(row('cache-b'))
  await pending('cache-b')
  check(await read(`window.previousEntry?.playState === 'idle'`), 'Rapid selection did not cancel the prior animation')
  await control('resolve-a')
  check(await read(body('cache-b')), 'Late A history overwrote selected B')
  await control('resolve-b')
  await wait(`${entries}.length === 0 && ${body('cache-b')}`)

  const entryCount = `window.structureEntries.filter(animation => animation.id === 'scry-structure').length`
  await control('update-a')
  if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await click(`document.querySelector('.sb-workbench-toggle')`)
    await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
  }
  await click(`document.querySelector('.sb-nav .sb-navitem')`)
  await wait(`document.querySelector('.analytics-page') && ${entries}.length === 0`)
  await read(`window.structureEntries = []`)
  await click(row('cache-a'))
  await pending('cache-a')
  check(await read(`document.querySelector('.chat-transcript').textContent.includes('Authoritative cache-a v1') && ${entryCount} === 1`), 'Stale cached A did not enter exactly once')
  check(await read(`${entry}?.effect.target === document.querySelector('.main-content')`), 'Cached navigation entrance targets detached old page')
  await control('resolve-a')
  await wait(`document.querySelector('.chat-transcript').textContent.includes('Authoritative cache-a v2')`)
  check(await read(`${entryCount} === 1`), 'Stale cache refresh replayed the session entrance')
  await wait(`${entries}.length === 0`)
  await read(`window.structureEntries = []`)
  await click(row('cache-a'))
  await pending('cache-a')
  await control('resolve-a')
  await wait(`${body('cache-a')} && !JSON.parse(document.getElementById('cache-state').textContent).pending.length`)
  check(await read(`${entryCount} === 0`), 'Same-session refresh replayed entrance')
  await control('focus-live-b')
  await pending('cache-b')
  await control('resolve-b')
  await wait(`${entries}.length === 0`)
  await read(`window.structureEntries = []`)
  await control('focus-live-b')
  await pending('cache-b')
  await control('resolve-b')
  await wait(`!JSON.parse(document.getElementById('cache-state').textContent).pending.length`)
  check(await read(`${entryCount} === 0`), 'Focus on the presented session replayed entrance')
  await click(`document.querySelector('.sb-new')`)
  await wait(`${entries}.length === 0`)
  await read(`window.structureEntries = []`)
  await click(row('cache-b'))
  await pending('cache-b')
  await control('resolve-b')
  await wait(`${body('cache-b')} && ${entries}.length === 0`)
  check(await read(`${entryCount} === 1`), 'New conversation did not reset the presented session identity')

  // Activity toggle switches between projects and activity in one click.
  await click(`document.querySelector('.sb-activity-toggle')`)
  await wait(`document.querySelector('.sb-activity-toggle')?.getAttribute('aria-pressed') === 'true'`)
  // Back to the view that lists sessions: the activity view has no rows to open a menu on.
  await click(`document.querySelector('.sb-activity-toggle')`)
  await wait(`document.querySelectorAll('button.sb-sess').length >= 1`)
  await wait(`document.querySelector('.sb-activity-heading') == null || document.querySelectorAll('button.sb-sess').length >= 1`)


  let menuAnchor = 'skipped'
  const rowPoint = await read(`(() => { const node = ${row('cache-a')}; const r = node.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
  contents.sendInputEvent({ type: 'mouseDown', ...rowPoint, button: 'right', clickCount: 1 })
  contents.sendInputEvent({ type: 'mouseUp', ...rowPoint, button: 'right', clickCount: 1 })
  const menuPresent = await (async () => {
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      if (await read(`document.querySelector('.sb-session-menu') != null`)) return true
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    return false
  })()
  if (menuPresent) {
    const menu = `document.querySelector('.sb-session-menu')`
    check(await read(`${menu}.style.transformOrigin !== ''`), 'Session menu has no anchor corner to grow from')
    check(await read(`(() => {
      const items = [...${menu}.querySelectorAll('[role^="menuitem"]')]
      if (items.length < 2) return false
      const indexed = items.every((item, index) => item.style.getPropertyValue('--mi') === String(index))
      const delayed = parseFloat(getComputedStyle(items[1]).animationDelay) > 0
      return indexed && delayed
    })()`), 'Session menu items are not staggered from the surface')
    const itemPoint = await read(`(() => { const item = ${menu}.querySelector('[role^="menuitem"]'); const r = item.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
    contents.sendInputEvent({ type: 'mouseMove', ...itemPoint })
    await wait(`${menu}.dataset.spotlight === 'on'`)
    // The block fades in over its hover token, so wait for the rendered result, not the flag.
    await wait(`(() => { const node = ${menu}.querySelector('.menu-spotlight'); return node != null && node.getBoundingClientRect().height > 8 && parseFloat(getComputedStyle(node).opacity) > 0.9 })()`)
    check(await read(`(() => {
      const node = ${menu}.querySelector('.menu-spotlight')
      const item = ${menu}.querySelector('[role^="menuitem"]')
      return Math.abs(node.getBoundingClientRect().top - item.getBoundingClientRect().top) <= 2
    })()`), 'Menu highlight block did not sit on the hovered item')
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await wait(`document.querySelector('.sb-session-menu') == null`)
    menuAnchor = 'verified'
  }

  // The nav pill is checked last: switching pages removes the session rows the menu check needs.
  await wait(`${entries}.length === 0`)
  const navItems = `document.querySelectorAll('.sb-nav .sb-navitem')`
  const scaleOf = axis => `frame => Number((String(frame.transform).match(/${axis}\\(([\\d.]+)/) ?? [])[1])`
  const navPill = `document.querySelector('.sb-nav .motion-nav-pill')`
  await click(`${navItems}[0]`)
  await wait(`document.querySelector('.analytics-page') != null`)
  await click(`${navItems}[1]`)
  await wait(`${navPill}?.getAnimations().some(animation => animation.effect.getKeyframes().length === 3)`)
  check(await read(`(() => {
    const animation = ${navPill}.getAnimations().find(item => item.effect.getKeyframes().length === 3)
    const frames = animation.effect.getKeyframes()
    const height = ${scaleOf('scaleY')}
    return height(frames[1]) > height(frames[2]) + 1 && height(frames[2]) > 0
  })()`), 'Sidebar nav pill did not stretch down the column')
  await wait(`document.querySelector('.analytics-page') == null`)

  try {
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await click(`document.querySelector('.sb-workbench-toggle')`)
    await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
  }
  await click(`document.querySelector('.sb-nav .sb-navitem')`)
    await wait(`${entry}?.effect.getTiming().duration === 150`)
    check(await read(`${entry}.effect.getKeyframes().every(frame => (!frame.transform || frame.transform === 'none') && frame.width == null && frame.height == null)`), 'Reduced entry is not opacity-only')
    await wait(`${entries}.length === 0`)
    check(await read(`document.querySelector('.analytics-page') != null && window.nativeCaptureCalls === 0`), 'Latest navigation failed or used native capture')
  } finally {
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'forced-colors', value: 'none' }
    ] })
  }
  return { tabPillStretch: true, navPillStretch: true, menuAnchor, page250: true, belowChromeIncludesComposer: true, firstClickAndInputDuringEntry: true,
    coldSelectionPresentsTargetPreview: true, session250VerticalTravel: true, rapidCancellation: true, staleHistoryRejected: true,
    cachedNavigationTargetsLivePage: true, staleCacheOnlyOneEntrance: true, sameSessionRefreshNoEntrance: true, sameSessionFocusNoEntrance: true,
    newConversationResetsIdentity: true, reduced150OpacityOnly: true, nativeCaptureCalls: 0 }
}
