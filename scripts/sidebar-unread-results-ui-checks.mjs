// Real Sidebar and native input, with the same unread snapshot used by the App.
export async function exerciseSidebarUnreadResults(contents) {
  const read = expression => contents.executeJavaScript(expression)
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await read(expression)) return
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    const list = await read("(() => { const el = document.querySelector('.sb-list'); return el && [el.scrollTop, el.clientHeight, el.scrollHeight] })()")
    throw new Error(`Sidebar unread results condition timed out: ${expression}; list=${list}`)
  }
  const click = async selector => {
    const point = await read(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'nearest' });
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (!node.contains(document.elementFromPoint(x, y))) throw new Error('Obscured target: ' + ${JSON.stringify(selector)});
      return { x, y };
    })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const row = '.sb-activity [data-provider="pi"]'
  const group = `document.querySelector(${JSON.stringify(row)})?.closest('[data-activity-group]')?.dataset.activityGroup`
  const layoutIdle = `document.querySelector('.sb-activity').getAnimations({ subtree: true }).every(animation => !animation.effect.target.hasAttribute('data-motion-key'))`
  await wait('window.activityFixture && document.querySelector(".sb-activity-toggle")')
  for (const phase of ['unknown', 'failed', 'completed']) {
    await read(`window.activityFixture.setPhase('${phase}'); window.activityFixture.setUnread(true)`)
    await wait(`document.querySelector('.sb-sess[data-provider="pi"] .sb-unread') != null`)
    await click('.sb-activity-toggle')
    // A completed result also stays in review until the user has read it.
    await wait(`${group} === 'updates' && ${layoutIdle}`)
    await wait(`document.querySelector('#sidebar-activity-updates')?.textContent === '待查看'`)
    await click(row)
    if (phase === 'completed') {
      await wait(`${group} === 'completed' && !document.querySelector(${JSON.stringify(row)}).querySelector('.sb-unread') && ${layoutIdle}`)
    } else if (phase === 'failed') {
      // 已读只清掉未读标记：终态失败仍留在“待查看”，不会因为读过就消失。
      await wait(`document.querySelector(${JSON.stringify(row)}) != null && !document.querySelector(${JSON.stringify(row)}).querySelector('.sb-unread') && ${layoutIdle}`)
      await wait(`${group} === 'updates'`)
    } else {
      await wait(`!document.querySelector(${JSON.stringify(row)}) && ${layoutIdle}`)
    }
    await click('.sb-activity-toggle')
  }
  // A notification disappearing expands the viewport. At the bottom Chromium
  // would clamp scrollTop and deliver this native click to a different row.
  const list = "document.querySelector('.sb-list')"
  const target = "[...document.querySelectorAll('.sb-proj .sb-sess')].find(button => button.querySelector('.sb-sesstext').textContent === '历史记录 67')"
  await read('window.activityFixture.setBulk(true); window.activityFixture.setNotice(true)')
  await wait(`${target} && document.querySelector('.background-notice')`)
  const mouse = event => contents.debugger.sendCommand('Input.dispatchMouseEvent', event)
  const wheel = { type: 'mouseWheel', x: 120, y: 250, deltaX: 0 }
  await mouse({ type: 'mouseMoved', x: wheel.x, y: wheel.y })
  await mouse({ ...wheel, deltaY: 10000 })
  await wait(`${list}.scrollTop > 0 && ${list}.scrollHeight === ${list}.scrollTop + ${list}.clientHeight`)
  const point = await read(`(() => {
    const node = ${target};
    const { x, y, width, height } = node.getBoundingClientRect();
    const list = ${list};
    window.sidebarHits = [];
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      document.addEventListener(type, event => {
        window.sidebarHits.push({ type, trusted: event.isTrusted, matched: event.composedPath().includes(node) });
      }, { capture: true, once: true });
    }
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2), top: list.scrollTop, height: list.clientHeight, total: list.scrollHeight };
  })()`)
  const position = { x: point.x, y: point.y }
  await mouse({ type: 'mouseMoved', ...position })
  await wait(`${target}.matches(':hover') && ${target}.contains(document.elementFromPoint(${point.x}, ${point.y}))`)
  await read('window.activityFixture.setNotice(false)')
  await wait(`!document.querySelector('.background-notice') && ${list}.clientHeight > ${point.height}`)
  await mouse({ type: 'mousePressed', ...position, button: 'left', clickCount: 1 })
  await mouse({ type: 'mouseReleased', ...position, button: 'left', clickCount: 1 })
  await wait('window.sidebarHits.length === 3')
  const selected = await read(`({ hits: window.sidebarHits, selection: document.querySelector('#activity-selection').textContent,
    cwd: document.querySelector('#activity-selection-cwd').textContent,
    provider: document.querySelector('#activity-selection-provider').textContent, current: ${target}.getAttribute('aria-current'),
    focused: document.activeElement === ${target}, top: ${list}.scrollTop })`)
  if (!selected.hits.every(hit => hit.trusted && hit.matched) || selected.selection !== 'history-67' ||
      selected.cwd !== '/fixture/storefront' || selected.provider !== 'pi' || selected.current !== 'true' ||
      !selected.focused || selected.top !== point.top) {
    throw new Error('Notice removal changed the session under the pointer or its selection: ' + JSON.stringify({ point, selected }))
  }
  await mouse({ ...wheel, ...position, deltaY: -20 })
  await wait(`${list}.scrollTop < ${point.top} && ${list}.scrollTop > ${point.total} - ${list}.clientHeight`)
  await mouse({ type: 'mouseMoved', x: 500, y: 250 })
  await wait(`!${list}.matches(':hover') && ${list}.scrollHeight === ${point.total}`)
  await mouse({ type: 'mouseMoved', x: wheel.x, y: wheel.y })
  await mouse({ ...wheel, deltaY: -10000 })
  await wait(`${list}.scrollTop === 0 && ${list}.scrollHeight === ${point.total}`)
  await mouse({ ...wheel, deltaY: 10000 })
  await wait(`${list}.scrollTop === ${point.total} - ${list}.clientHeight`)
  // The pointer can already be in the list when a notice arrives. A trackpad
  // scroll without a pointer move must also preserve the new reading position.
  await read('window.activityFixture.setNotice(true)')
  await wait(`${list}.clientHeight === ${point.height}`)
  await mouse({ ...wheel, deltaY: 10000 })
  await wait(`${list}.scrollTop === ${point.top}`)
  await read('window.activityFixture.setNotice(false)')
  await wait(`!document.querySelector('.background-notice') && ${list}.clientHeight > ${point.height} && ${list}.scrollTop === ${point.top}`)
  await click('.sb-search-toggle')
  await wait("document.querySelector('.sb-search-drawer')?.dataset.open === 'true' && document.querySelector('.sb-search-drawer').getAnimations({ subtree: true }).length === 0")
  await wait("document.activeElement === document.querySelector('.sb-search input')")
  await contents.insertText('历史记')
  await wait("document.querySelectorAll('.sb-proj .sb-sess').length === 70")
  await read('window.activityFixture.setNotice(true)')
  await wait("document.querySelector('.background-notice')")
  await mouse({ type: 'mouseMoved', x: wheel.x, y: wheel.y })
  await mouse({ ...wheel, deltaY: 10000 })
  await wait(`${list}.scrollTop === ${list}.scrollHeight - ${list}.clientHeight`)
  const before = await read(`({ height: ${list}.clientHeight, top: ${list}.scrollTop })`)
  await contents.insertText('录')
  await wait(`document.querySelector('.sb-search input').value === '历史记录' &&
    document.querySelectorAll('.sb-proj .sb-sess').length === 70 && ${list}.scrollTop === ${before.top}`)
  await read('window.activityFixture.setNotice(false)')
  await wait(`${list}.clientHeight > ${before.height} && ${list}.scrollTop === ${before.top}`)
  await contents.insertText(' · 本周')
  await wait(`${list}.matches(':hover') && document.querySelectorAll('.sb-proj .sb-sess').length === 10 &&
    ${list}.scrollTop === 0 && ${list}.scrollHeight === ${list}.clientHeight`)
  await click('.sb-search-toggle')
  await wait("document.querySelectorAll('.sb-proj .sb-sess').length === 74 && !document.querySelector('.sb-search-drawer').dataset.open")
  await read('window.activityFixture.setBulk(false)')
  await wait(`${list}.scrollTop === 0 && ${list}.scrollHeight === ${list}.clientHeight`)
  await click('.sb-proj-toggle')
  await wait(`!document.querySelector('.sb-proj .sb-sess') && ${list}.scrollHeight === ${list}.clientHeight`)
  await click('.sb-proj-toggle')
  await wait(`document.querySelector('.sb-proj .sb-sess') && ${list}.scrollHeight === ${list}.clientHeight`)
  return { unknownAndFailedUnreadVisible: true, completedStartsInReview: true, completedSettlesWhenRead: true, readClearsUpdates: true, projectIndicatorParity: true, hoveredSessionAfterNotice: true }
}
