export async function exerciseSidebarActivityContinuation({ contents, screenshotPrefix, read, wait, point, click, check, row, group, layoutAnimations, titleAnimations, projectTypography, sampleRunMotion }) {
  // Group headings keep the state icons; rows stay clean, with no gutter marker.
  const hierarchy = await read(`(() => {
    const groups = Array.from(document.querySelectorAll('.sb-activity-heading')).map(heading => heading.dataset.activityGroup)
    const live = document.querySelector(${JSON.stringify(row)})
    const wrapper = live?.closest('.sb-sess-row')
    const meta = wrapper?.querySelector('.sb-session-meta')
    return { groups, live: wrapper?.dataset.live, rowMarker: Boolean(wrapper?.querySelector('.sb-row-marker')),
      headingOrb: Boolean(document.querySelector('.sb-activity-heading[data-activity-group="working"] .sb-activity-heading-icon .sb-run-orb')),
      provider: meta?.firstElementChild?.classList.contains('sb-provider'),
      worktree: Boolean(meta?.querySelector('.sb-worktree')),
      headingRule: Boolean(document.querySelector('.sb-activity-heading-rule')),
      ruleFlex: getComputedStyle(document.querySelector('.sb-activity-heading-rule')).flexGrow }
  })()`)
  check(hierarchy.groups.includes('working') && hierarchy.groups.includes('completed'), `Activity lost fixed group order: ${JSON.stringify(hierarchy)}`)
  check(hierarchy.live === 'true' && !hierarchy.rowMarker && hierarchy.headingOrb && hierarchy.provider && hierarchy.worktree,
    `Live worktree row lost its provider/branch contract or leaked a gutter icon: ${JSON.stringify(hierarchy)}`)
  check(hierarchy.headingRule && hierarchy.ruleFlex === '1', `Quiet group heading rule does not carry the divider: ${JSON.stringify(hierarchy)}`)

  // Group headings collapse through a real button and keep aria-expanded in sync.
  const firstHeadingButton = '.sb-activity-heading-btn'
  const firstGroupId = await read(`document.querySelector('.sb-activity-heading').dataset.activityGroup`)
  const beforeCollapse = await read(`document.querySelectorAll('.sb-activity-item[data-activity-group="${firstGroupId}"]').length`)
  await click(firstHeadingButton)
  await wait(`document.querySelector('.sb-activity-heading-btn').getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.sb-activity-item[data-activity-group="${firstGroupId}"]').length === 0`)
  await click(firstHeadingButton)
  await wait(`document.querySelector('.sb-activity-heading-btn').getAttribute('aria-expanded') === 'true' && document.querySelectorAll('.sb-activity-item[data-activity-group="${firstGroupId}"]').length === ${beforeCollapse}`)
  // Searching must reveal matches even when the matching group was collapsed.
  await click(firstHeadingButton)
  await wait(`document.querySelector('.sb-activity-heading-btn').getAttribute('aria-expanded') === 'false'`)
  await click('.sb-search-toggle')
  await wait(`document.querySelector('.sb-search-drawer')?.dataset.open === 'true' && document.querySelector('.sb-search input')?.getBoundingClientRect().height >= 20 && document.querySelector('.sb-search-drawer').getAnimations({ subtree: true }).length === 0`)
  await click('.sb-search input')
  await wait(`document.activeElement === document.querySelector('.sb-search input')`)
  await contents.insertText('Retry failed webhook delivery')
  await wait(`document.querySelectorAll('.sb-activity-item').length === 1 && document.querySelector('.sb-activity').textContent.includes('Retry failed webhook delivery')`)
  await read(`document.querySelector('.sb-search input').select()`)
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await wait(`document.querySelector('.sb-search input').value === ''`)
  await click('.sb-search-toggle')
  await wait(`document.querySelector('.sb-activity-heading-btn')?.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.sb-activity-item[data-activity-group="${firstGroupId}"]').length === 0`)
  await click(firstHeadingButton)
  await wait(`document.querySelectorAll('.sb-activity-item[data-activity-group="${firstGroupId}"]').length === ${beforeCollapse}`)

  // A watched running row settles into the completed group with no gutter icon.
  await read(`window.activityRow = document.querySelector(${JSON.stringify(row)}); window.activityFixture.setPhase('completed')`)
  await wait(`${group} === 'completed' && window.activityRow.closest('.sb-sess-row').querySelector('.sb-run-done') == null`)
  check(await read(`window.activityRow.offsetHeight === 52 && window.activityRow.closest('.sb-sess-row').querySelector('.sb-row-marker') == null && Boolean(document.querySelector('.sb-activity-heading[data-activity-group="completed"] .sb-activity-heading-icon'))`),
    'Settled completed row leaked a gutter icon or lost its unified two-line height')

  // An unread completion belongs to review first; reading it lets it settle as completed.
  await read('window.activityFixture.setUnread(true)')
  await wait(`${group} === 'updates' && window.activityRow.classList.contains('unread')`)
  check(await read(`(() => {
    const wrapper = window.activityRow.closest('.sb-sess-row')
    return wrapper.querySelector('.sb-row-marker') == null && window.activityRow.offsetHeight === 52
  })()`), 'Unread completed row changed the unified row or leaked a gutter icon')
  await read(`window.activityRow = document.querySelector(${JSON.stringify(row)})`)
  await wait(`${layoutAnimations}.length === 0`)
  await click(row)
  await wait(`!window.activityRow.classList.contains('unread') && ${group} === 'completed'`)
  check(await read(`window.activityRow.offsetHeight === 52 && window.activityRow.closest('.sb-sess-row').querySelector('.sb-row-marker') == null`),
    'Read completed row left the unified 52px completed group')

  try {
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await wait(`matchMedia('(prefers-reduced-motion: reduce)').matches`)
    await read(`window.activityFixture.setPhase('working')`)
    await wait(`${group} === 'working'`)
    const reducedState = await read(`(() => {
      const wrapper = window.activityRow.closest('.sb-sess-row')
      const title = window.activityRow.querySelector('.sb-sesstext')
      const orb = document.querySelector('.sb-activity-heading[data-activity-group="working"] .sb-activity-heading-icon .sb-run-orb')
      getComputedStyle(title).backgroundColor
      title.style.backgroundColor = 'rgb(20, 40, 60)'
      getComputedStyle(title).backgroundColor
      const result = { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, layout: ${layoutAnimations}.length,
        title: ${titleAnimations}.map(animation => ({ name: animation.animationName, property: animation.transitionProperty })),
        colorAnimations: title.getAnimations().length, fill: getComputedStyle(title).webkitTextFillColor,
        orbAnimations: orb ? [getComputedStyle(orb, '::before').animationName, getComputedStyle(orb, '::after').animationName] : ['missing'],
        runAnimations: wrapper.getAnimations({ subtree: true }).filter(animation => animation.animationName?.startsWith('sb-run-')).length }
      title.style.backgroundColor = ''
      return result
    })()`)
    check(reducedState.reduced && reducedState.layout === 0 && reducedState.title.length === 0 && reducedState.colorAnimations === 0 && reducedState.fill !== 'rgba(0, 0, 0, 0)' && reducedState.orbAnimations.every(name => name === 'none') && reducedState.runAnimations === 0,
      `Reduced-motion moves/hides the title or keeps run motion: ${JSON.stringify(reducedState)}`)
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'forced-colors', value: 'active' }] })
    await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await wait(`matchMedia('(forced-colors: active)').matches`)
    check(await read(`${titleAnimations}.length === 0 && getComputedStyle(window.activityRow.querySelector('.sb-sesstext')).webkitTextFillColor !== 'rgba(0, 0, 0, 0)' && !document.querySelector('.sb-row-marker') && Boolean(document.querySelector('.sb-activity-heading[data-activity-group="working"] .sb-activity-heading-icon'))`), 'Forced colors hides or animates the working title or heading marker')
  } finally {
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'forced-colors', value: 'none' }
    ] })
  }
  await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  await wait(`!matchMedia('(forced-colors: active)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches`)
  check(await read(`window.activityRow === document.querySelector(${JSON.stringify(row)})`), 'Reduced-motion state change remounted the row')
  await wait(`${layoutAnimations}.length === 0`)

  // Unknown outcome disappears; terminal failure stays in updates and its unread dot clears on read.
  await read("window.activityFixture.setPhase('unknown')")
  await wait(`!document.querySelector(${JSON.stringify(row)})`)
  await read("window.activityFixture.setPhase('failed')")
  await wait(`${group} === 'updates' && document.querySelector(${JSON.stringify(row)}) != null`)
  check(await read(`document.querySelector('[data-activity-group="completed"] .sb-sess[data-provider="pi"]') == null && !document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row').querySelector('.sb-row-marker, .sb-run-orb')`), 'Non-success terminal evidence appeared completed or leaked a gutter icon')
  await read('window.activityFixture.setUnread(true)')
  await wait(`${group} === 'updates' && document.querySelector(${JSON.stringify(row)}).classList.contains('unread') && ${layoutAnimations}.length === 0`)
  await click(row)
  await wait(`!document.querySelector(${JSON.stringify(row)}).classList.contains('unread') && ${layoutAnimations}.length === 0`)
  await read("window.activityFixture.setPhase('working')")
  await wait(`${group} === 'working' && ${layoutAnimations}.length === 0`)

  // Pin and archive still use the worktree path, even from the activity group.
  await click(`[aria-label="置顶会话：Retry failed webhook delivery"]`)
  await wait(`document.querySelector('#activity-pinned').textContent === 'true'`)
  check(await read(`document.querySelector('#activity-action-cwd').textContent === '/fixture/storefront-worktree'`), 'Pin must use the session worktree')
  await click(`[aria-label="取消置顶：Retry failed webhook delivery"]`)
  await wait(`document.querySelector('#activity-pinned').textContent === 'false'`)
  // Forty completed rows keep cross-group FLIP and the bounded history.
  await read("window.activityFixture.setPhase('completed'); window.activityFixture.setBulk(true)")
  await wait(`document.querySelectorAll('.sb-activity-item[data-activity-group="completed"]').length === 40 && ${layoutAnimations}.length === 0`)
  check(await read("document.querySelectorAll('.sb-activity-item').length === 41"), 'Large activity baseline changed its presentation limit')
  await read(`window.largeActivityRow = document.querySelector(${JSON.stringify(row)}).closest('[data-motion-key]'); window.activityFixture.setPhase('working')`)
  await wait(`${group} === 'working'`)
  check(await read(`document.querySelector(${JSON.stringify(row)}).closest('[data-motion-key]') === window.largeActivityRow && window.largeActivityRow.getAnimations().some(animation => animation.id === 'scry-list-reorder' && animation.effect.getTiming().duration === 250 && animation.effect.getKeyframes().some(frame => frame.transform && new DOMMatrixReadOnly(frame.transform).m42 !== 0))`), 'Large activity survivor did not retain its 250ms transform')
  await wait(`${layoutAnimations}.length === 0`)
  await read('window.activityFixture.setBulk(false)')
  await wait(`${layoutAnimations}.length === 0`)
  await click(row)
  await wait(`document.activeElement === document.querySelector(${JSON.stringify(row)})`)
  await click('[aria-label="存档会话：Retry failed webhook delivery"]')
  await wait(`!document.querySelector(${JSON.stringify(row)})`)
  check(await read(`document.querySelector('#activity-action-cwd').textContent === '/fixture/storefront-worktree'`), 'Archive must use the session worktree')

  await read('window.activityFixture.setBulk(true)')
  await wait(`document.querySelector('.sb-activity-limit')?.textContent.includes('31')`)
  check(await read(`document.querySelectorAll('.sb-activity-item').length === 41`), 'History DOM is not bounded')
  await click('.sb-search-toggle')
  await wait(`document.querySelector('.sb-search-drawer')?.dataset.open === 'true' && document.querySelector('.sb-search input')?.getBoundingClientRect().height >= 20 && document.querySelector('.sb-search-drawer').getAnimations({ subtree: true }).length === 0`)
  await click('.sb-search input')
  await wait(`document.activeElement === document.querySelector('.sb-search input')`)
  await contents.insertText('历史记录 69')
  await wait(`document.querySelectorAll('.sb-activity-item').length === 1 && document.querySelector('.sb-activity').textContent.includes('历史记录 69')`)
  await contents.insertText('不存在')
  await wait(`document.querySelector('.sb-activity .sb-empty') != null`)
  await click('.sb-activity-toggle')
  await wait(`!document.querySelector('.sb-activity') && document.querySelector('.sidebar')?.dataset.sidebarView === 'projects'`)
  check(await read(`document.querySelector('.sb-list-header')?.children.length === 1`), 'The 动态 title returned to the project view')
  await read('window.activityFixture.unmount()')
  await wait(`!document.querySelector('.sidebar')`)
  return { groupsAndHeadings: true, collapsibleHeadings: true, quietCheckSettle: true, unifiedRowHeight: true, worktreeSelectionAndActions: true,
    pinAndArchive: true, reducedMotion: true, forcedColors: true, unknownAndFailed: true, crossGroupFLIP: true, boundedHistory: true, searchAndEmpty: true, originalView: true, unmount: true,
    sharedTypography: true, workingMotion: true, longTitleContrast: true, staticTerminalTitles: true }
}
