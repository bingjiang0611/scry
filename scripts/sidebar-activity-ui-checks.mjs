import { exerciseSidebarActivityContinuation } from './sidebar-activity-ui-continuation.mjs'

// The particle rail is a real content area: its text overlays it, so compare only
// pixels outside the text rectangles and require both crops to share one size.
export async function sampleRunParticles({ theme, title, rowSelector, check, read, contents }) {
  const sample = await read(`(() => {
    const wrapper = document.querySelector(${JSON.stringify(rowSelector)}).closest('.sb-sess-row');
    const fx = wrapper.querySelector('.sb-run-fx');
    if (!fx) return null;
    const bounds = fx.getBoundingClientRect();
    const textRects = ['.sb-sesstext', '.sb-run-state', '.sb-run-hint', '.sb-sesstime', '.sb-provider', '.sb-unread', '.sb-sess-acts', '.sb-activity-status', '.sb-run-done']
      .flatMap(selector => Array.from(wrapper.querySelectorAll(selector)))
      .map(node => {
        const rect = node.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      });
    return { x: Math.floor(bounds.x), y: Math.floor(bounds.y), width: Math.ceil(bounds.width), height: Math.ceil(bounds.height), textRects };
  })()`)
  check(sample && sample.width >= 8 && sample.height >= 8, `${title} ${theme} particle rail collapsed: ${JSON.stringify(sample)}`)
  const frames = []
  for (const [frameIndex, fraction] of [0, 0.5].entries()) {
    const duration = await read(`(async () => {
      const wrapper = document.querySelector(${JSON.stringify(rowSelector)}).closest('.sb-sess-row');
      const dust = Array.from(wrapper.querySelectorAll('.sb-run-fx .sb-run-dust'));
      let duration = 0;
      for (const node of dust) {
        const animation = node.getAnimations().find(item => item.animationName === 'sb-run-dust-drift');
        if (!animation) continue;
        animation.pause();
        await animation.ready;
        duration = Math.max(duration, Number(animation.effect.getComputedTiming().duration));
      }
      for (const node of dust) {
        for (const animation of node.getAnimations()) {
          if (animation.animationName === 'sb-run-dust-drift') animation.currentTime = duration * ${fraction};
        }
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return duration;
    })()`)
    check(duration > 0, `${title} ${theme} particle animation has no duration`)
    const color = [frameIndex === 0 ? 17 : 19, theme === 'dark' ? 29 : 31, 43]
    let onPaint
    let timer
    const painted = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        contents.off('paint', onPaint)
        reject(new Error(`${title} ${theme} paint sample timed out`))
      }, 5000)
      onPaint = (_event, _dirty, frame) => {
        try {
          const pixel = frame.crop({ x: 1, y: 1, width: 1, height: 1 }).toBitmap()
          if (pixel[0] !== color[2] || pixel[1] !== color[1] || pixel[2] !== color[0] || pixel[3] !== 255) return
          const image = frame.crop({ x: sample.x, y: sample.y, width: sample.width, height: sample.height })
          resolve({ image, size: image.getSize(), bitmap: Buffer.from(image.toBitmap()) })
        } catch (error) {
          reject(error)
        }
      }
      contents.on('paint', onPaint)
    })
    try {
      await read(`document.querySelector('#sidebar-paint-fence').style.backgroundColor = 'rgb(${color.join(',')})'`)
      contents.invalidate()
      frames.push(await painted)
    } finally {
      clearTimeout(timer)
      contents.off('paint', onPaint)
    }
  }
  const [first, second] = frames
  check(first.size.width === second.size.width && first.size.height === second.size.height && first.bitmap.length === second.bitmap.length,
    `${title} ${theme} particle frames changed size: ${JSON.stringify([first.size, second.size])}`)
  let visiblePixels = 0
  let maxDelta = 0
  for (let y = 0; y < first.size.height; y++) {
    for (let x = 0; x < first.size.width; x++) {
      const globalX = sample.x + x
      const globalY = sample.y + y
      if (sample.textRects.some(rect => globalX >= rect.left && globalX < rect.right && globalY >= rect.top && globalY < rect.bottom)) continue
      const index = (y * first.size.width + x) * 4
      const delta = Math.max(...[0, 1, 2].map(channel => Math.abs(first.bitmap[index + channel] - second.bitmap[index + channel])))
      maxDelta = Math.max(maxDelta, delta)
      if (delta >= 40) visiblePixels++
    }
  }
  check(visiblePixels >= 20, `${title} ${theme} running particle drift is too faint: ${visiblePixels} pixels changed by >=40/255; maxDelta=${maxDelta}`)
  await read(`(() => {
    const wrapper = document.querySelector(${JSON.stringify(rowSelector)}).closest('.sb-sess-row');
    for (const dust of wrapper.querySelectorAll('.sb-run-fx .sb-run-dust')) {
      for (const animation of dust.getAnimations()) if (animation.animationName === 'sb-run-dust-drift') animation.play();
    }
  })()`)
  return { visiblePixels, maxDelta }
}

// Isolated Electron fixture; real React, CSS, Web Animations and native input events.
export async function exerciseSidebarActivity(contents, screenshotPrefix) {
  const check = (value, message) => { if (!value) throw new Error(`Sidebar activity: ${message}`) }
  const read = expression => contents.executeJavaScript(expression)
  const sampleParticles = options => sampleRunParticles({ ...options, check, read, contents })
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await read(expression)) return
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    const state = await read(`({ focused: document.activeElement?.outerHTML.slice(0, 240), query: document.querySelector('.sb-search input')?.value })`)
    throw new Error(`Sidebar activity condition timed out: ${expression}; state=${JSON.stringify(state)}`)
  }
  const point = async selector => {
    await wait(`document.querySelector(${JSON.stringify(selector)}) != null`)
    return read(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'nearest' });
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (!node.contains(document.elementFromPoint(x, y))) throw new Error('Obscured target: ' + ${JSON.stringify(selector)});
      return { x, y };
    })()`)
  }
  const click = async selector => {
    const position = await point(selector)
    contents.sendInputEvent({ type: 'mouseDown', ...position, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...position, button: 'left', clickCount: 1 })
  }
  const row = `.sb-activity .sb-sess[data-provider="pi"]`
  const group = `document.querySelector(${JSON.stringify(row)})?.closest('[data-activity-group]')?.dataset.activityGroup`
  const layoutAnimations = `document.querySelector('.sb-activity').getAnimations({ subtree: true }).filter(animation => animation.effect.target.hasAttribute('data-motion-key'))`
  await wait('window.activityFixture && document.querySelector("[role=tab]")')
  check(await read(`document.querySelector('[role="tab"][aria-selected="true"]').textContent === '项目'`), 'Original project view is not the default')
  check(await read(`document.querySelector('.sb-search input').placeholder === '搜索会话或项目'`), 'Search placeholder was not refined')
  check(await read(`(() => {
    const live = document.querySelector('.sb-sess-row[data-live="true"] .sb-sess');
    const history = document.querySelector('.sb-sess-row:not([data-live="true"]) .sb-sess');
    // Layout heights are integers; a rect also carries compositor transforms and subpixel
    // mapping, so a settling row could read 56.0000152 and fail an exact comparison.
    return live?.offsetHeight === 56 && history?.offsetHeight === 36 &&
      document.querySelector('.sb-proj-head').offsetHeight === 32;
  })()`), 'Live and history rows do not use the refined rhythm')
  if (screenshotPrefix) require('node:fs').writeFileSync(`${screenshotPrefix}-projects.png`, (await contents.capturePage({ x: 0, y: 0, width: 280, height: 650 })).toPNG())
  const projectTypography = await read(`(() => {
    const style = getComputedStyle(document.querySelector('.sb-sess .sb-sesstext'));
    return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight };
  })()`)
  await click('#activity-sidebar-view-projects')
  await wait(`document.activeElement?.id === 'activity-sidebar-view-projects'`)
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' })
  await wait(`document.activeElement?.id === 'activity-sidebar-view-activity' && ${group} === 'working'`)
  check(projectTypography.size === '13px' && projectTypography.weight === '400', 'Project titles do not use the refined type scale')
  const activityTypography = await read(`(() => {
    const style = getComputedStyle(document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext'));
    return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight };
  })()`)
  check(JSON.stringify(activityTypography) === JSON.stringify(projectTypography), 'Activity titles do not match project-list typography')
  const titleAnimations = `document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext').getAnimations()`
  check(await read(`${titleAnimations}.length === 0`), 'A working title still carries a text sweep')
  const unselectedMotion = await read(`(() => {
    const button = document.querySelector(${JSON.stringify(row)})
    const orb = button.querySelector('.sb-run-orb')
    const wave = orb?.querySelector('.sb-run-wave')
    const animation = wave?.getAnimations().find(item => item.animationName === 'sb-run-wave-drift')
    return { live: button.closest('.sb-sess-row').dataset.live, orb: Boolean(orb),
      infinite: Boolean(animation) && animation.effect.getComputedTiming().endTime === Infinity,
      gutter: orb ? Math.round(orb.getBoundingClientRect().left - button.getBoundingClientRect().left) : -1 }
  })()`)
  check(unselectedMotion.live === 'true' && unselectedMotion.orb && unselectedMotion.infinite, `Unselected running row has no moving orb: ${JSON.stringify(unselectedMotion)}`)
  check(unselectedMotion.gutter >= 0 && unselectedMotion.gutter <= 16, `Running orb left its left gutter: ${JSON.stringify(unselectedMotion)}`)
  const orbTravel = await read(`(async () => {
    const wave = document.querySelector(${JSON.stringify(row)}).querySelector('.sb-run-wave')
    const animation = wave.getAnimations().find(item => item.animationName === 'sb-run-wave-drift')
    animation.pause(); await animation.ready
    const half = Number(animation.effect.getComputedTiming().duration) / 2
    animation.currentTime = 0
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const before = getComputedStyle(wave).transform
    animation.currentTime = half
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const after = getComputedStyle(wave).transform
    animation.play()
    return { before, after }
  })()`)
  check(orbTravel.before !== orbTravel.after, `Running orb waves do not travel: ${JSON.stringify(orbTravel)}`)
  check(await read(`Array.from(document.querySelectorAll('[data-activity-group="completed"] .sb-sesstext')).every(title => title.getAnimations().length === 0 && getComputedStyle(title).webkitTextFillColor !== 'rgba(0, 0, 0, 0)')`), 'Completed titles inherited run motion')
  await click(row)
  await wait(`document.querySelector('#activity-selection').textContent === 'webhook' && document.activeElement === document.querySelector(${JSON.stringify(row)})`)
  check(await read(`document.querySelector('#activity-selection-cwd').textContent === '/fixture/storefront-worktree' && document.querySelector(${JSON.stringify(row)}).getAttribute('aria-current') === 'true'`), 'Activity click must select the session worktree, not its project root')
  check(await read(`(() => {
    const wrapper = document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row')
    return wrapper.dataset.active === 'true' && Boolean(wrapper.querySelector('.sb-run-fx .sb-run-dust')) &&
      !wrapper.querySelector('.sb-run-orb')
  })()`), 'Selected running row lost its particle rail')
  await wait(`Number(getComputedStyle(document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row').querySelector('.sb-sess-acts')).opacity) === 1`)
  await read('window.activityFixture.setLongTitle(true)')
  await wait(`document.querySelector(${JSON.stringify(row)}).textContent.includes('/design-loop ios')`)
  check(await read(`(() => { const title = document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext'); return title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis'; })()`), 'Long running title does not truncate')
  check(await read(`(() => {
    const button = document.querySelector(${JSON.stringify(row)})
    const title = button.querySelector('.sb-sesstext').getBoundingClientRect()
    const firstAct = button.closest('.sb-sess-row').querySelector('.sb-act')
    return Boolean(firstAct) && title.right <= firstAct.getBoundingClientRect().left + 1
  })()`), 'The first action covers the long running title')
  await read(`(() => {
    const marker = document.createElement('i');
    marker.id = 'sidebar-paint-fence';
    marker.style.cssText = 'position:fixed;left:0;top:0;width:4px;height:4px;z-index:2147483647;pointer-events:none;forced-color-adjust:none';
    document.body.append(marker);
  })()`)
  for (const theme of ['dark', 'light']) {
    await read(`document.documentElement.dataset.theme = '${theme}'`)
    await wait(`getComputedStyle(document.querySelector('.sidebar')).backgroundColor === '${theme === 'light' ? 'rgb(247, 247, 245)' : 'rgb(24, 24, 24)'}'`)
    await wait(`document.querySelector('.sidebar').getAnimations({ subtree: true }).every(animation => animation.effect.getComputedTiming().endTime === Infinity)`)
    const dustTravel = await read(`(async () => {
      const dust = document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row').querySelector('.sb-run-dust')
      const animation = dust?.getAnimations().find(item => item.animationName === 'sb-run-dust-drift')
      if (!animation) return null
      animation.pause(); await animation.ready
      const half = Number(animation.effect.getComputedTiming().duration) / 2
      animation.currentTime = 0
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const before = getComputedStyle(dust).transform
      animation.currentTime = half
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const after = getComputedStyle(dust).transform
      animation.play()
      return { before, after, infinite: animation.effect.getComputedTiming().endTime === Infinity }
    })()`)
    check(dustTravel?.infinite && dustTravel.before !== dustTravel.after, `Long ${theme} running particles do not drift: ${JSON.stringify(dustTravel)}`)
    check(await read(`getComputedStyle(document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext')).webkitTextFillColor !== 'rgba(0, 0, 0, 0)'`), `Long ${theme} running title is not opaque`)
    await sampleParticles({ theme, title: 'Long', rowSelector: row })
    if (screenshotPrefix) require('node:fs').writeFileSync(`${screenshotPrefix}-live-${theme}.png`, (await contents.capturePage({ x: 0, y: 0, width: 280, height: 650 })).toPNG())
  }
  await read(`document.querySelector('#sidebar-paint-fence')?.remove(); window.activityFixture.setLongTitle(false); document.documentElement.dataset.theme = 'dark'`)
  await wait(`document.querySelector(${JSON.stringify(row)}).textContent.includes('Retry failed webhook delivery')`)
  check(await read(`document.querySelectorAll('.sb-activity-heading').length === 2 && !document.querySelector('.sb-activity-project') && !document.querySelector('.sb-activity-heading span')`), 'Empty groups, project subtitles or counts leaked into the flat list')
  return exerciseSidebarActivityContinuation({ contents, screenshotPrefix, read, wait, point, click, check, row, group, layoutAnimations, titleAnimations, projectTypography, sampleRunParticles: sampleParticles })
}
