import { exerciseSidebarActivityContinuation } from './sidebar-activity-ui-continuation.mjs'

// The running mark is one CSS orb in the left gutter: its ::before rotates (3.2s)
// and ::after breathes (2.8s). Verify real animations without pixel sampling.
export async function sampleRunMotion({ theme, title, rowSelector, check, read }) {
  const result = await read(`(async () => {
    const button = document.querySelector(${JSON.stringify(rowSelector)});
    const wrapper = button.closest('.sb-sess-row');
    const orb = wrapper.querySelector('.sb-row-marker .sb-run-orb');
    if (!orb) return { orb: false };
    const before = getComputedStyle(orb, '::before');
    const after = getComputedStyle(orb, '::after');
    const spin = orb.getAnimations({ subtree: true }).find(animation => animation.animationName === 'sb-run-spin');
    const breathe = orb.getAnimations({ subtree: true }).find(animation => animation.animationName === 'sb-run-breathe');
    if (!spin || !breathe) return { orb: true, spin: Boolean(spin), breathe: Boolean(breathe) };
    spin.pause(); await spin.ready;
    const duration = Number(spin.effect.getComputedTiming().duration);
    spin.currentTime = 0;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const start = before.transform;
    spin.currentTime = duration / 2;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const half = before.transform;
    spin.play();
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      orb: true,
      spin: Boolean(spin) && spin.effect.getComputedTiming().endTime === Infinity && duration === 3200 && spin.effect.getTiming().easing === 'linear',
      breathe: Boolean(breathe) && breathe.effect.getComputedTiming().endTime === Infinity && Number(breathe.effect.getTiming().duration) === 2800,
      beforeAnimations: before.animationName,
      afterAnimations: after.animationName,
      borderRadius: before.borderRadius,
      accentColor: before.borderTopColor,
      accent,
      start,
      half
    };
  })()`)
  check(result.orb, `${title} ${theme} running row has no gutter orb: ${JSON.stringify(result)}`)
  check(result.spin && result.breathe && result.beforeAnimations === 'sb-run-spin' && result.afterAnimations === 'sb-run-breathe',
    `${title} ${theme} orb motion is not the refined 3.2s spin + 2.8s breathe: ${JSON.stringify(result)}`)
  check(result.borderRadius === '50%' && result.accentColor === result.accent, `${title} ${theme} orb left the accent/dot geometry: ${JSON.stringify(result)}`)
  check(result.start !== result.half, `${title} ${theme} orb does not rotate: ${JSON.stringify(result)}`)
  return { spinMs: 3200, breatheMs: 2800 }
}

// Isolated Electron fixture; real React, CSS, Web Animations and native input events.
export async function exerciseSidebarActivity(contents, screenshotPrefix) {
  const check = (value, message) => { if (!value) throw new Error(`Sidebar activity: ${message}`) }
  const read = expression => contents.executeJavaScript(expression)
  const sampleMotion = options => sampleRunMotion({ ...options, check, read })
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
  await wait('window.activityFixture && document.querySelector(".sb-activity-toggle")')
  check(await read(`document.querySelector('.sb-activity-toggle').getAttribute('aria-pressed') === 'false' && document.querySelector('.sb-list-header')?.children.length === 1`), 'Sidebar title was not removed or project view is not the default')
  check(await read(`document.querySelector('.sb-search input').placeholder === '搜索会话或项目'`), 'Search placeholder was not refined')
  check(await read(`(() => {
    const live = document.querySelector('.sb-sess-row[data-live="true"] .sb-sess');
    const history = document.querySelector('.sb-sess-row:not([data-live="true"]) .sb-sess');
    const meta = lives => lives.querySelector('.sb-session-meta');
    const providerFirst = button => button.querySelector('.sb-session-meta').firstElementChild?.classList.contains('sb-provider');
    return live?.offsetHeight === 52 && history?.offsetHeight === 52 &&
      document.querySelector('.sb-proj-head').offsetHeight === 32 &&
      providerFirst(live) && providerFirst(history) &&
      Boolean(meta(live)?.closest('.sb-session-meta')) &&
      document.querySelector('.sb-sess-row .sb-row-marker') != null;
  })()`), 'Every sidebar row must use the unified 52px two-line layout with provider-first meta')
  if (screenshotPrefix) require('node:fs').writeFileSync(`${screenshotPrefix}-projects.png`, (await contents.capturePage({ x: 0, y: 0, width: 280, height: 650 })).toPNG())
  const projectTypography = await read(`(() => {
    const style = getComputedStyle(document.querySelector('.sb-sess .sb-sesstext'));
    return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight };
  })()`)
  await click('.sb-activity-toggle')
  await wait(`document.querySelector('.sb-activity-toggle')?.getAttribute('aria-pressed') === 'true' && ${group} === 'working'`)
  check(projectTypography.size === '13px' && projectTypography.weight === '500', 'Project titles do not use the refined type scale')
  const activityTypography = await read(`(() => {
    const style = getComputedStyle(document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext'));
    return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight };
  })()`)
  check(JSON.stringify(activityTypography) === JSON.stringify(projectTypography), 'Activity titles do not match project-list typography')
  const titleAnimations = `document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext').getAnimations()`
  check(await read(`${titleAnimations}.length === 0`), 'A working title still carries a text animation')
  const unselectedMotion = await read(`(() => {
    const button = document.querySelector(${JSON.stringify(row)})
    const wrapper = button.closest('.sb-sess-row')
    const orb = wrapper.querySelector('.sb-row-marker .sb-run-orb')
    const spin = orb?.getAnimations({ subtree: true }).find(item => item.animationName === 'sb-run-spin')
    return { live: wrapper.dataset.live, orb: Boolean(orb), noParticles: !wrapper.querySelector('.sb-run-fx'),
      infinite: Boolean(spin) && spin.effect.getComputedTiming().endTime === Infinity,
      gutter: orb ? Math.round(orb.getBoundingClientRect().left - button.getBoundingClientRect().left) : -1 }
  })()`)
  check(unselectedMotion.live === 'true' && unselectedMotion.orb && unselectedMotion.noParticles && unselectedMotion.infinite,
    `Unselected running row has no moving gutter orb: ${JSON.stringify(unselectedMotion)}`)
  check(unselectedMotion.gutter >= 0 && unselectedMotion.gutter <= 16, `Running orb left its left gutter: ${JSON.stringify(unselectedMotion)}`)
  check(await read(`Array.from(document.querySelectorAll('[data-activity-group="completed"] .sb-sesstext')).every(title => title.getAnimations().length === 0 && getComputedStyle(title).webkitTextFillColor !== 'rgba(0, 0, 0, 0)')`), 'Completed titles inherited run motion')
  check(await read(`(() => {
    const wrapper = document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row')
    return Boolean(wrapper.querySelector('.sb-worktree')) &&
      wrapper.querySelector('.sb-session-meta').children[0].classList.contains('sb-provider') &&
      wrapper.querySelector('.sb-session-meta').children[1].classList.contains('sb-worktree')
  })()`), 'Worktree session does not show the provider then branch mark on the meta line')
  await click(row)
  await wait(`document.querySelector('#activity-selection').textContent === 'webhook' && document.activeElement === document.querySelector(${JSON.stringify(row)})`)
  check(await read(`document.querySelector('#activity-selection-cwd').textContent === '/fixture/storefront-worktree' && document.querySelector(${JSON.stringify(row)}).getAttribute('aria-current') === 'true'`), 'Activity click must select the session worktree, not its project root')
  check(await read(`(() => {
    const wrapper = document.querySelector(${JSON.stringify(row)}).closest('.sb-sess-row')
    const selected = wrapper.querySelector('.sb-sess')
    const shadow = getComputedStyle(selected).boxShadow
    return wrapper.dataset.active === 'true' && Boolean(wrapper.querySelector('.sb-run-orb')) &&
      !wrapper.querySelector('.sb-run-fx') &&
      shadow.includes('inset') && !shadow.includes('8px') &&
      getComputedStyle(selected, '::before').backgroundColor !== 'rgba(0, 0, 0, 0)'
  })()`), 'Selected running row lost its quiet surface, left rail or orb')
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
  for (const theme of ['dark', 'light']) {
    await read(`document.documentElement.dataset.theme = '${theme}'`)
    await wait(`getComputedStyle(document.querySelector('.sidebar')).backgroundColor === '${theme === 'light' ? 'rgb(247, 247, 245)' : 'rgb(24, 24, 24)'}'`)
    await wait(`document.querySelector('.sidebar').getAnimations({ subtree: true }).every(animation => animation.effect.getComputedTiming().endTime === Infinity)`)
    check(await read(`getComputedStyle(document.querySelector(${JSON.stringify(row)}).querySelector('.sb-sesstext')).webkitTextFillColor !== 'rgba(0, 0, 0, 0)'`), `Long ${theme} running title is not opaque`)
    await sampleMotion({ theme, title: 'Long', rowSelector: row })
    if (screenshotPrefix) require('node:fs').writeFileSync(`${screenshotPrefix}-live-${theme}.png`, (await contents.capturePage({ x: 0, y: 0, width: 280, height: 650 })).toPNG())
  }
  await read(`window.activityFixture.setLongTitle(false); document.documentElement.dataset.theme = 'dark'`)
  await wait(`document.querySelector(${JSON.stringify(row)}).textContent.includes('Retry failed webhook delivery')`)
  check(await read(`(() => {
    const headings = Array.from(document.querySelectorAll('.sb-activity-heading'))
    return headings.length === 2 && headings.every(heading => {
      const button = heading.querySelector('.sb-activity-heading-btn')
      const label = heading.querySelector('.sb-activity-heading-label')
      return button?.getAttribute('aria-expanded') === 'true' &&
        Boolean(heading.querySelector('.sb-activity-heading-icon')) &&
        Boolean(heading.querySelector('.sb-activity-heading-rule')) &&
        Boolean(heading.querySelector('.sb-activity-heading-chev')) &&
        Boolean(label?.textContent.trim()) && !/\d/.test(heading.textContent)
    }) && !document.querySelector('.sb-activity-project')
  })()`), 'Activity headings lost their collapsible quiet-group structure or leaked counts')
  return exerciseSidebarActivityContinuation({ contents, screenshotPrefix, read, wait, point, click, check, row, group, layoutAnimations, titleAnimations, projectTypography, sampleRunMotion: sampleMotion })
}
