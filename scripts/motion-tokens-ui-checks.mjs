export async function exerciseMotionTokens(contents) {
  const check = (value, message) => { if (!value) throw new Error(`Motion tokens: ${message}`) }
  const read = expression => contents.executeJavaScript(expression)
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await read(expression)) return
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    throw new Error(`Motion tokens condition timed out: ${expression}`)
  }
  const point = async selector => {
    await wait(`document.querySelector(${JSON.stringify(selector)}) != null`)
    await read(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', behavior: 'instant' })`)
    return read(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      const rect = node.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
    })()`)
  }
  const hover = async selector => {
    const position = await point(selector)
    contents.sendInputEvent({ type: 'mouseMove', ...position })
    await wait(`document.querySelector(${JSON.stringify(selector)}).matches(':hover')`)
  }
  const transform = selector => read(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).transform`)
  const checkNoTransform = async (selector, label) => {
    check(await transform(selector) === 'none', `${label} moved on hover/focus`)
  }

  await wait('window.motionFixture && document.querySelector(".tool-group-row") && document.querySelector(".send")')
  await wait('window.streamFixture && document.querySelector("#motion-stream .stream-word")')
  await read(`(() => {
    window.__streamFirst = document.querySelector('#motion-stream .stream-word')
    window.__streamWords = document.querySelectorAll('#motion-stream .stream-word').length
  })()`)
  await read(`(() => {
    for (let index = 0; index < 4; index++) window.streamFixture.append('next' + index + ' ')
  })()`)
  await wait(`document.querySelectorAll('#motion-stream .stream-word').length > window.__streamWords`)
  await read('new Promise(resolve => setTimeout(resolve, 450))')
  const streamStability = await read(`({
    connected: window.__streamFirst.isConnected,
    sameNode: window.__streamFirst === document.querySelector('#motion-stream .stream-word'),
    running: window.__streamFirst.getAnimations().filter(animation => animation.playState === 'running').length
  })`)
  // 流式采样只允许追加新词；重建已显示的词会让整段淡入从头重播（画面一直闪）。
  check(streamStability.connected && streamStability.sameNode,
    `流式采样重建了已显示的词：${JSON.stringify(streamStability)}`)
  check(streamStability.running === 0, `已显示的词重新播了入场动画：${JSON.stringify(streamStability)}`)
  const toolGroup = await point('.tool-group-row')
  contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...toolGroup })
  contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...toolGroup })
  await wait('document.querySelector(".tool-card") != null')
  // This fixture measures hover, not the newly mounted 200ms disclosure.
  await read(`Promise.all(document.querySelector('#motion-tool').getAnimations({ subtree: true }).filter(animation => animation.effect.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))`)
  const ambientReduced = await read("matchMedia('(prefers-reduced-motion: reduce)').matches")
  await contents.debugger.attach('1.3')
  await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
  })
  await wait("!matchMedia('(prefers-reduced-motion: reduce)').matches")
  const tokens = await read(`({
    large: getComputedStyle(document.documentElement).getPropertyValue('--duration-lg').trim(),
    entrance: getComputedStyle(document.documentElement).getPropertyValue('--ease-out').trim(),
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
  })`)
  check(tokens.large === '400ms', `the large token is not 400ms: ${JSON.stringify(tokens)}`)
  check(tokens.entrance === 'cubic-bezier(0, 0, 0.58, 1)', `the shared entrance token is missing: ${JSON.stringify(tokens)}`)

  // The native files disclosure must grow its content, moving the rows below it,
  // instead of revealing them in one frame. Chromium exposes no transition events for
  // `::details-content`, so the interpolated pseudo-element height is the evidence.
  const filesDisclosure = await read(`(() => {
    const details = document.querySelector('#motion-tool .files-summary:not(.diff)')
    if (!details) return { missing: true }
    const contract = getComputedStyle(details, '::details-content')
    return { missing: false, open: details.open, property: contract.transitionProperty, duration: contract.transitionDuration }
  })()`)
  check(!filesDisclosure.missing, 'The motion fixture no longer renders a files disclosure')
  check(!filesDisclosure.open, `Files disclosure should start collapsed: ${JSON.stringify(filesDisclosure)}`)
  // Collapsed carries `--enter-content-exit-duration` (200ms); the 260ms sampling below
  // still catches it mid-flight.
  check(filesDisclosure.property.includes('height') && parseFloat(filesDisclosure.duration) === 0.2,
    `Files disclosure lost its height transition: ${JSON.stringify(filesDisclosure)}`)
  const filesRun = await read(`(async () => {
    const details = document.querySelector('#motion-tool .files-summary:not(.diff)')
    const summary = details.querySelector('summary')
    // The host box is what the rows below actually move with, and it is a layout value
    // that stays readable on every frame; the pseudo-element string can be auto.
    const boxHeight = () => details.getBoundingClientRect().height
    const frames = duration => new Promise(resolve => {
      const started = performance.now()
      const samples = []
      const tick = () => {
        samples.push({ at: Math.round(performance.now() - started), height: Number(boxHeight().toFixed(1)) })
        if (performance.now() - started < duration) requestAnimationFrame(tick)
        else resolve(samples)
      }
      requestAnimationFrame(tick)
    })
    const collapsed = { open: details.open, height: boxHeight() }
    summary.click()
    const opening = await frames(260)
    const opened = { open: details.open, height: boxHeight(), rows: details.querySelector('.files-body')?.getBoundingClientRect().height ?? 0 }
    summary.click()
    const closing = await frames(260)
    const closed = { open: details.open, height: boxHeight() }
    return { collapsed, opening, opened, closing, closed }
  })()`)
  const midFlight = (samples, from, to) => samples.some(entry =>
    entry.height > Math.min(from, to) + 1 && entry.height < Math.max(from, to) - 1)
  check(!filesRun.collapsed.open && filesRun.opened.open && filesRun.opened.rows > 0,
    `Files disclosure did not toggle: ${JSON.stringify({ collapsed: filesRun.collapsed, opened: filesRun.opened })}`)
  check(filesRun.opened.height > filesRun.collapsed.height + 4,
    `Open files disclosure does not take more room: ${JSON.stringify({ collapsed: filesRun.collapsed, opened: filesRun.opened })}`)
  check(midFlight(filesRun.opening, filesRun.collapsed.height, filesRun.opened.height),
    `Files disclosure popped open instead of growing: ${JSON.stringify(filesRun.opening)}`)
  check(!filesRun.closed.open, `Files disclosure stayed open: ${JSON.stringify(filesRun.closed)}`)
  check(midFlight(filesRun.closing, filesRun.closed.height, filesRun.opened.height),
    `Files disclosure snapped closed: ${JSON.stringify(filesRun.closing)}`)

  for (const theme of ['dark', 'light']) {
    await read(`document.documentElement.dataset.theme = '${theme}'`)
    await hover('.tool-card')
    await checkNoTransform('.tool-card', `${theme} tool card`)
    await hover('.send')
    await checkNoTransform('.send', `${theme} send button`)
    await hover('#motion-sidebar .sb-sess')
    await checkNoTransform('#motion-sidebar .sb-sess', `${theme} activity row`)
    await hover('#motion-analysis .overview-metric')
    await checkNoTransform('#motion-analysis .overview-metric', `${theme} analysis metric`)
  }

  for (const selector of ['.tool-card .tool-row', '.send', '#motion-sidebar .sb-sess', '#motion-analysis button']) {
    await read(`document.querySelector(${JSON.stringify(selector)})?.focus()`)
    await checkNoTransform(selector, selector)
  }

  try {
    // Establish both media-query controls, regardless of the runner's preference.
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    })
    await wait("!matchMedia('(prefers-reduced-motion: reduce)').matches")
    const positions = `[...document.querySelectorAll('.sb-activity [data-motion-key]')]
      .map(node => ({ key: node.dataset.motionKey, group: node.dataset.activityGroup, top: node.offsetTop }))`
    const before = await read(positions)
    // Keep real Animation objects even if observation happens after completion.
    await read(`(() => {
      const animate = Element.prototype.animate
      const created = []
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args)
        if (this.hasAttribute('data-motion-key') && this.closest('.sb-activity')) created.push(animation)
        return animation
      }
      window.__motionReorder = { created, restore: () => { Element.prototype.animate = animate } }
    })()`)
    try {
      await read('window.motionFixture.reorder()')
      await wait(`document.querySelector('[data-motion-key="motion-session"]').dataset.activityGroup === 'attention'`)
      const normal = await read(`({
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        positions: ${positions},
        animations: window.__motionReorder.created.map(animation => ({
          id: animation.id, duration: animation.effect.getTiming().duration, frames: animation.effect.getKeyframes()
        }))
      })`)
      check(!normal.reduced && normal.animations.some(animation => animation.duration === 250 && animation.frames.some(frame => frame.transform != null)),
        `normal reorder did not produce the 250ms FLIP positive control: ${JSON.stringify({ ambientReduced, before, normal })}`)
    } finally {
      await read('window.__motionReorder.restore(); delete window.__motionReorder')
    }

    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    })
    await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")
    await read('window.motionFixture.reorder()')
    await wait(`document.querySelector('[data-motion-key="motion-session"]').dataset.activityGroup === 'working'`)
    const reduced = await read(`(() => {
      const row = document.querySelector('[data-motion-key="motion-session"] .sb-sess')
      const activity = document.querySelector('.sb-activity')
      const keyframes = animation => animation.effect?.getKeyframes?.() ?? []
      const layoutAnimations = activity.getAnimations({ subtree: true }).filter(animation =>
        animation.effect?.target?.hasAttribute('data-motion-key') && keyframes(animation).some(frame => frame.transform != null)
      )
      const style = getComputedStyle(row)
      return {
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        group: row.closest('[data-activity-group]')?.getAttribute('data-activity-group'),
        layoutAnimations: layoutAnimations.length,
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
        transitionTimingFunction: style.transitionTimingFunction
      }
    })()`)
    check(reduced.reduced && reduced.group === 'working', `reduced-motion reorder did not commit: ${JSON.stringify(reduced)}`)
    check(reduced.layoutAnimations === 0, `reduced-motion reorder still animates transforms: ${JSON.stringify(reduced)}`)
    // Isolate the next background-color change from the preceding theme switch.
    // Keep the assertions below about newly created transitions unchanged.
    await read(`Promise.all([...document.querySelectorAll('#motion-instant, #motion-none, #motion-sidebar .sb-sess-row, #motion-sidebar .sb-sesstext, #motion-micro')].flatMap(node => node.getAnimations().map(animation => animation.finished)))`)
    const colorChanges = await read(`(() => {
      const selectors = ['#motion-instant', '#motion-none', '#motion-sidebar .sb-sess-row', '#motion-sidebar .sb-sesstext', '#motion-micro']
      return selectors.map(selector => {
        const node = document.querySelector(selector)
        getComputedStyle(node).backgroundColor
        node.style.backgroundColor = 'rgb(20, 40, 60)'
        getComputedStyle(node).backgroundColor
        return { selector, animations: node.getAnimations().map(animation => ({
          property: animation.transitionProperty,
          duration: animation.effect.getTiming().duration,
          easing: animation.effect.getTiming().easing
        })) }
      })
    })()`)
    for (const entry of colorChanges.slice(0, -1)) {
      check(entry.animations.length === 0, `reduced motion added an undeclared color transition: ${JSON.stringify(entry)}`)
    }
    const micro = colorChanges.at(-1)
    check(micro.animations.length === 1 && micro.animations[0].property === 'background-color' &&
      micro.animations[0].duration === 150 && micro.animations[0].easing === 'cubic-bezier(0, 0, 0.58, 1)',
    `the declared micro color transition changed: ${JSON.stringify(micro)}`)
  } finally {
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] }).catch(() => {})
    contents.debugger.detach()
  }

  return {
    cssTokens: true,
    ambientReducedMotion: ambientReduced,
    normalMotionReorder: true,
    themes: ['dark', 'light'],
    hoverStates: ['tool-card', 'composer-send', 'sidebar-activity', 'analysis'],
    focusStates: true,
    reducedMotionReorder: true,
    reducedMotionColorTransition: 'declared 150ms ease-out',
    noUndeclaredColorTransitions: true,
    reducedMotionTransformAnimation: false,
    filesDisclosure: 'height transition on ::details-content'
  }
}

// The production App uses its existing synthetic smoke adapter in a temporary HOME/workspace.
export async function exerciseMotionApp(cdp, evaluate) {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const captures = mkdtempSync(join(tmpdir(), 'scry-motion-app-'))
  const wait = async expression => evaluate(`(async () => {
    const deadline = Date.now() + 15000;
    while (!(${expression})) {
      if (Date.now() > deadline) throw new Error('Motion App state timed out: ' + ${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  })()`)
  const point = async selector => {
    await wait(`document.querySelector(${JSON.stringify(selector)}) != null`)
    return evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = node.getBoundingClientRect();
      const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      if (!node.contains(document.elementFromPoint(point.x, point.y))) throw new Error('Occluded motion target: ' + ${JSON.stringify(selector)});
      return point;
    })()`)
  }
  const click = async selector => {
    const position = await point(selector)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...position })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...position })
  }
  const hover = async selector => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(selector) })
    await wait(`document.querySelector(${JSON.stringify(selector)}).matches(':hover')`)
    if (await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).transform`) !== 'none') {
      throw new Error(`Motion App target moved: ${selector}`)
    }
  }
  const capture = async name => {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(captures, `${name}.png`), Buffer.from(result.data, 'base64'))
  }
  await click('button.sb-sess')
  await click('.sb-new')
  await click('.runtime-composer textarea')
  await cdp.send('Input.insertText', { text: 'motion foundation smoke' })
  await wait('document.querySelector(".send")?.disabled === false')
  await click('.send')
  await wait('document.querySelector(".tool-group-row") != null && document.querySelector(".stop") == null')
  await click('.runtime-composer textarea')
  await cdp.send('Input.insertText', { text: 'unsent motion draft' })
  for (const theme of ['dark', 'light']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`)
    await click('.tool-group-row')
    await wait('document.querySelector(".chat-body .tool-card") != null')
    await hover('button.sb-sess')
    await hover('.chat-body .tool-card')
    await hover('.runtime-composer .send')
    await capture(`${theme}-chat`)
    if (await evaluate(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
      await click('.sb-workbench-toggle')
      await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
    }
    await click('.sb-nav .sb-navitem:first-child')
    await wait('document.querySelector(".analytics-page .analytics-range button") != null')
    await hover('.analytics-range button')
    await capture(`${theme}-analytics`)
    await click('button.sb-sess')
    await wait('document.querySelector(".runtime-composer .send")?.disabled === false && document.querySelector(".runtime-composer textarea")?.value === "unsent motion draft"')
  }
  return { test: 'motion foundation production App', themes: ['dark', 'light'], nativeSend: true,
    unsentDraftRetained: true, hoverNoDisplacement: ['sidebar', 'tool-card', 'composer', 'analytics'], captures }
}
