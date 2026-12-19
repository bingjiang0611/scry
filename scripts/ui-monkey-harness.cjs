// Bombadil-style property-based UI fuzzing engine for the isolated Scry renderer.
// It selects real DOM targets, dispatches Chromium input events, checks invariants after
// every action, and shrinks a failing trace by replaying subsequences on a fresh page.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WEIRD_TEXT = [
  '<script>alert(1)</script>',
  '\u0000\u0001\u0007',
  '\u202e\u2066reversed\u2069',
  '"\'`${x}',
  '  \n\t\n  ',
  '🙈💥'.repeat(12),
  'a'.repeat(400),
  '../../../etc/passwd',
  '{{[[%%]]}}',
  '你好，世界\u000b',
  'NaN undefined null __proto__ constructor'
]

const CANDIDATE_SCRIPT = `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    if (el.closest('[inert]')) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false
    return true
  }
  const selectorFor = (el) => {
    if (el.id) return '#' + CSS.escape(el.id)
    const parts = []
    let node = el
    while (node && node !== document.body && node !== document.documentElement) {
      let nth = 1
      let sib = node
      while ((sib = sib.previousElementSibling)) if (sib.tagName === node.tagName) nth++
      const classes = typeof node.className === 'string'
        ? node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).map(c => '.' + CSS.escape(c)).join('')
        : ''
      parts.unshift(node.tagName.toLowerCase() + classes + ':nth-of-type(' + nth + ')')
      node = node.parentElement
    }
    return parts.join(' > ')
  }
  const describe = (el) => {
    const text = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      aria: el.getAttribute('aria-label') || null,
      title: el.getAttribute('title') || null,
      text,
      cls: typeof el.className === 'string' ? el.className.trim().split(/\\s+/).slice(0, 4).join(' ') : ''
    }
  }
  const selector = 'button, a[href], summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], select, input, textarea, [contenteditable="true"]'
  const nodes = [...document.querySelectorAll(selector)].filter(visible)
  const rects = nodes.map((el) => {
    const rect = el.getBoundingClientRect()
    const meta = describe(el)
    const hot = /sb-sess|设置|技能|MCP|Meta|提示词|关闭|取消|删除|编辑|保存|确认|返回|归档|会话|Settings|Skills|close|cancel|delete|edit|save|confirm/i.test(meta.text + ' ' + meta.cls + ' ' + (meta.aria || ''))
    const isInput = el.matches('input, textarea, [contenteditable="true"]')
    return { selector: selectorFor(el), meta, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, hot, isInput, disabled: !!el.disabled }
  })
  return {
    candidates: rects.filter((item) => !item.isInput && !item.disabled),
    inputs: rects.filter((item) => item.isInput && !item.disabled),
    viewport: { width: innerWidth, height: innerHeight }
  }
})()`

const INVARIANT_SCRIPT = `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    if (el.closest('[inert]')) return false
    const style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
  }
  const normalize = (text) => (text || '').replace(/\\s+/g, ' ').trim()
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible)
  const dialogGroups = new Map()
  for (const dialog of dialogs) {
    const labelled = dialog.getAttribute('aria-labelledby')
    const title = normalize((labelled && document.getElementById(labelled)?.textContent) || dialog.querySelector('.modal-head b, h1, h2')?.textContent || '')
    const key = title || dialog.className || 'dialog'
    const list = dialogGroups.get(key) || []
    list.push(normalize(dialog.textContent).slice(0, 120))
    dialogGroups.set(key, list)
  }
  const duplicateDialogs = [...dialogGroups.entries()].filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ key, count: list.length, samples: list }))
  const topLevelDialogs = dialogs.filter((dialog) => !dialog.parentElement?.closest('[role="dialog"]'))
  const stackedModals = topLevelDialogs.length > 1
    ? topLevelDialogs.map((dialog) => {
        const labelled = dialog.getAttribute('aria-labelledby')
        return normalize((labelled && document.getElementById(labelled)?.textContent) || dialog.querySelector('.modal-head b, h1, h2')?.textContent || dialog.className)
      })
    : []

  const cards = [...document.querySelectorAll('.question-result, .intervention-card, .question-pending-fallback')].filter(visible)
  const cardGroups = new Map()
  for (const card of cards) {
    const key = (card.getAttribute('aria-label') || card.className || 'card') + '|' + normalize(card.textContent).slice(0, 400)
    const list = cardGroups.get(key) || []
    list.push(card.className)
    cardGroups.set(key, list)
  }
  const duplicateCards = [...cardGroups.entries()].filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ key: key.slice(0, 120), count: list.length }))

  const menus = [...document.querySelectorAll('[role="menu"], .surface-menu, .diff-scope-menu, .sb-session-menu, .sb-project-menu, .claude-picker-popover')].filter(visible)
  const menuGroups = new Map()
  for (const menu of menus) {
    const key = (menu.getAttribute('aria-label') || menu.className || 'menu').replace(/\s+/g, ' ').trim()
    const list = menuGroups.get(key) || []
    list.push(menu.getAttribute('aria-label') || menu.className)
    menuGroups.set(key, list)
  }
  const duplicateMenus = [...menuGroups.entries()].filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ key, count: list.length }))
  const stackedMenus = menus.length > 1
    ? menus.map((menu) => (menu.getAttribute('aria-label') || menu.className || 'menu').replace(/\s+/g, ' ').trim())
    : []

  const notices = [...document.querySelectorAll('.background-notice, .notice')].filter(visible)
  const noticeGroups = new Map()
  for (const notice of notices) {
    const key = normalize(notice.textContent).slice(0, 160)
    if (!key) continue
    const list = noticeGroups.get(key) || []
    list.push(notice.className)
    noticeGroups.set(key, list)
  }
  const duplicateNotices = [...noticeGroups.entries()].filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ key: key.slice(0, 120), count: list.length }))

  const root = document.getElementById('root')
  const text = normalize(document.body?.innerText)
  const errBoundary = Boolean(document.querySelector('.err-boundary'))
  const whiteScreen = !root || root.childElementCount === 0 || (!text && dialogs.length === 0) || errBoundary
  const interactiveCount = [...document.querySelectorAll('button, a[href], input, textarea, [role="button"], [role="tab"]')].filter(visible).length
  const frozenUi = interactiveCount === 0 && !whiteScreen
  const errors = (window.__monkeyErrors || []).slice(0, 5)
  const violation = whiteScreen || frozenUi || errors.length > 0 || duplicateDialogs.length > 0 || stackedModals.length > 0 || duplicateCards.length > 0 || duplicateMenus.length > 0 || stackedMenus.length > 0 || duplicateNotices.length > 0
  return {
    violation,
    whiteScreen,
    frozenUi,
    errBoundary,
    errors,
    duplicateDialogs,
    stackedModals,
    duplicateCards,
    duplicateMenus,
    stackedMenus,
    duplicateNotices,
    dialogTitles: [...dialogGroups.keys()],
    cardCount: cards.length,
    textLength: text.length
  }
})()`

const COVERAGE_SCRIPT = `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden'
  }
  const selectors = [
    ['.analytics-page', 'view:analytics'], ['.quota-page', 'view:quota'], ['.machines-page', 'view:machines'],
    ['.meta-prompts-view', 'view:meta-prompts'], ['.remote-view', 'view:remote'], ['.sc-panel', 'panel:source-control'],
    ['.workspace-panel', 'panel:workspace'], ['.surface-content-overview', 'surface:overview'],
    ['.surface-content-files', 'surface:files'], ['.surface-content-diff', 'surface:diff'],
    ['.surface-content-source-control', 'surface:source-control'], ['.surface-content-terminal', 'surface:terminal'],
    ['.surface-content-agents', 'surface:agents'], ['.surface-content-artifacts', 'surface:artifacts'],
    ['.surface-content-side-chat', 'surface:side-chat'], ['.surface-menu', 'overlay:surface-menu'],
    ['.settings-modal', 'dialog:settings'], ['.hosts-add-modal', 'dialog:hosts-add'],
    ['.inventory-modal', 'dialog:inventory'], ['.question-result', 'card:question-result'],
    ['.intervention-card', 'card:intervention'], ['.background-notice', 'notice:background'],
    ['.diff-scope-menu', 'overlay:diff-scope'], ['.sb-session-menu', 'overlay:session-menu'],
    ['.sb-project-menu', 'overlay:project-menu'], ['.claude-picker-popover', 'overlay:cli-picker'],
    ['.mp-editor', 'meta:editor'], ['.mp-delete-confirm', 'meta:delete-confirm'],
    ['.workspace-dialog', 'dialog:workspace-trash'], ['.sc-confirm-detail', 'sc:confirm'],
    ['.artifact-create', 'artifact:create'], ['.side-chat-history', 'dialog:side-chat-history']
  ]
  const seen = []
  for (const [sel, name] of selectors) {
    if ([...document.querySelectorAll(sel)].some(visible)) seen.push(name)
  }
  for (const dialog of [...document.querySelectorAll('[role="dialog"]')].filter(visible)) {
    const labelled = dialog.getAttribute('aria-labelledby')
    const title = (labelled && document.getElementById(labelled)?.textContent || dialog.querySelector('.modal-head b, h1, h2')?.textContent || dialog.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
    if (title) seen.push('dialog:' + title)
  }
  if (document.querySelector('.sidebar [data-remote-session][aria-current="true"]')) seen.push('view:remote')
  const bodyText = document.body.innerText || ''
  for (const tab of ['外观', '已存档会话', '后台服务']) if (document.querySelector('.settings-modal') && bodyText.includes(tab)) seen.push('settings-tab:' + tab)
  return seen
})()`

function createEngine({ win, htmlPath, maxReplays = 70 }) {
  let consoleErrors = []
  const onConsole = (event, level, message) => {
    if (level >= 3 || String(message).startsWith('[scry] 渲染异常')) consoleErrors.push(String(message))
  }
  win.webContents.on('console-message', onConsole)

  const evaluate = (source) => win.webContents.executeJavaScript(source)

  async function reset() {
    consoleErrors = []
    await win.loadFile(htmlPath)
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const ready = await evaluate('Boolean(window.__monkeyReady) && document.getElementById("root")?.childElementCount > 0').catch(() => false)
      if (ready) break
      await sleep(40)
    }
    await sleep(80)
  }

  async function resolveTarget(action) {
    return evaluate(`(() => {
      const visible = (el) => {
        if (!el || !el.isConnected) return false
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        if (el.closest('[inert]')) return false
        const style = getComputedStyle(el)
        return style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none'
      }
      const action = ${JSON.stringify(action)}
      let el = null
      try { el = action.selector ? document.querySelector(action.selector) : null } catch {}
      if (!visible(el)) {
        const match = action.match || {}
        const root = action.scope ? document.querySelector(action.scope) : document
        if (action.scope && !root) return { found: false }
        const nodes = [...root.querySelectorAll('button, a[href], summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemradio"], select, input, textarea, [contenteditable="true"]')].filter(visible)
        el = nodes.find((node) => {
          const rawAs = node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || ''
          const text = rawAs.replace(/\\s+/g, ' ').trim().slice(0, 120)
          const full = (node.textContent || '').replace(/\\s+/g, ' ').trim()
          return (!match.tag || node.tagName.toLowerCase() === match.tag) && (match.id ? node.id === match.id : true) &&
            (match.aria ? node.getAttribute('aria-label') === match.aria : true) &&
            (match.title ? node.getAttribute('title') === match.title : true) &&
            (match.text ? (match.contains ? (text.includes(match.text) || full.includes(match.text)) : (text === match.text || full === match.text)) : true)
        }) || null
      }
      if (!visible(el)) return { found: false }
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const rect = el.getBoundingClientRect()
      return { found: true, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
    })()`)
  }

  async function dispatchClick(x, y, count, gap, button = 'left') {
    for (let index = 0; index < count; index++) {
      win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: index + 1 })
      win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: index + 1 })
      if (index + 1 < count) await sleep(gap)
    }
  }

  async function perform(action) {
    if (action.type === 'wait') {
      const deadline = Date.now() + (action.timeoutMs || 3000)
      const query = `(() => {
        const el = document.querySelector(${JSON.stringify(action.selector)})
        if (!el) return false
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
      })()`
      while (Date.now() < deadline) {
        if (await evaluate(query)) return true
        await sleep(30)
      }
      return false
    }
    if (action.type === 'switch_burst') {
      for (const sub of action.targets || []) {
        const target = await resolveTarget(sub)
        if (target.found) await dispatchClick(target.x, target.y, 1, 0)
        await sleep(action.gap || 15)
      }
    } else if (action.type === 'click') {
      const target = await resolveTarget(action)
      if (!target.found) return false
      await dispatchClick(target.x, target.y, action.count || 1, action.gap || 20)
    } else if (action.type === 'rightclick') {
      const target = await resolveTarget(action)
      if (!target.found) return false
      await dispatchClick(target.x, target.y, 1, 0, 'right')
    } else if (action.type === 'coords') {
      await dispatchClick(action.x, action.y, action.count || 1, action.gap || 20)
    } else if (action.type === 'key') {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: action.key, modifiers: action.modifiers || [] })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: action.key, modifiers: action.modifiers || [] })
    } else if (action.type === 'type') {
      const target = await resolveTarget(action)
      if (!target.found) return false
      await dispatchClick(target.x, target.y, 1, 0)
      await sleep(15)
      win.webContents.focus()
      win.webContents.insertText(action.text)
      if (action.submit) {
        await sleep(10)
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: [] })
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: [] })
      }
    }
    await sleep(action.afterMs || 55)
    return true
  }

  async function check() {
    const invariant = await evaluate(INVARIANT_SCRIPT)
    if (consoleErrors.length > 0 && !invariant.errors.length) {
      invariant.errors = consoleErrors.slice(0, 5)
      invariant.violation = true
    }
    return invariant
  }

  async function runReplay(actions, checkEvery = true) {
    await reset()
    const initial = await check()
    if (initial.violation) return { failed: true, at: -1, invariant: initial }
    for (let index = 0; index < actions.length; index++) {
      await perform(actions[index])
      if (checkEvery || index === actions.length - 1) {
        const invariant = await check()
        if (invariant.violation) return { failed: true, at: index, invariant }
      }
    }
    return { failed: false }
  }

  async function shrink(actions) {
    return shrinkSequence(actions, async (candidate) => (await runReplay(candidate, true)).failed, maxReplays)
  }

  const guidedActions = () => {
    const click = (scope, text, extra = {}) => ({ type: 'click', scope, match: { tag: 'button', text, contains: true, ...extra }, afterMs: 140 })
    const clickTitle = (title, scope) => ({ type: 'click', scope, match: { tag: 'button', title }, afterMs: 140 })
    const clickInDialog = (text, tag = 'button') => ({ type: 'click', scope: '[role="dialog"]', match: { tag, text, contains: true }, afterMs: 160 })
    const clickMenu = (text) => ({ type: 'click', scope: '[role="menu"]', match: { tag: 'button', text, contains: true }, afterMs: 220 })
    const escape = () => ({ type: 'key', key: 'Escape', afterMs: 180 })
    const clickSelector = (selector, afterMs = 180) => ({ type: 'click', selector, afterMs })
    const waitFor = (selector, timeoutMs = 4000) => ({ type: 'wait', selector, timeoutMs })
    const actions = []
    for (const label of ['分析', '额度', '机器', 'Meta Prompts']) {
      actions.push(click('nav.sb-nav', label))
      if (label === '机器') {
        actions.push(click('.machines-page', '添加主机'))
        actions.push(escape())
        actions.push(clickSelector('.hosts-row-toggle'))
      }
      if (label === 'Meta Prompts') {
        actions.push(click('.meta-prompts-view', '新建'))
        actions.push(escape())
        actions.push({ type: 'click', scope: '.meta-prompts-view', match: { tag: 'button', aria: '删除提示词' }, afterMs: 180 })
        actions.push(escape())
        actions.push({ type: 'click', scope: '.meta-prompts-view', match: { tag: 'button', aria: '编辑提示词' }, afterMs: 180 })
        actions.push(escape())
      }
    }
    actions.push(click('nav.sb-nav', '技能'))
    actions.push(clickInDialog('MCP', 'button'))
    actions.push(escape())
    actions.push(click('nav.sb-nav', 'MCP'))
    actions.push(clickInDialog('刷新 MCP'))
    actions.push(escape())
    actions.push(click('.sidebar', '设置'))
    actions.push(clickInDialog('已存档会话'))
    actions.push(clickInDialog('后台服务'))
    actions.push(clickInDialog('外观'))
    actions.push(escape())
    actions.push(clickSelector('.sidebar .sb-sess:not([data-remote-session]):not([data-conversation-id])', 300))
    actions.push(clickSelector('.sidebar [data-conversation-id]', 300))
    actions.push(clickSelector('.sidebar .sb-proj-more'))
    actions.push(escape())
    actions.push({ type: 'rightclick', selector: '.sidebar [data-conversation-id]', afterMs: 200 })
    actions.push(escape())
    actions.push(clickTitle('右侧工作区', '.topbar'))
    const surfaces = ['总览', '文件', 'Diff', '源代码管理', '终端', 'Agents', 'Artifacts']
    const surfaceSelectors = {
      '总览': '.surface-content-overview', '文件': '.surface-content-files', 'Diff': '.surface-content-diff',
      '源代码管理': '.surface-content-source-control', '终端': '.surface-content-terminal',
      'Agents': '.surface-content-agents', 'Artifacts': '.surface-content-artifacts'
    }
    for (const label of surfaces) {
      actions.push(clickTitle('添加 Surface', '.right-surface-panel'))
      actions.push(waitFor('[role="menu"]'))
      actions.push(clickMenu(label))
      actions.push(waitFor(surfaceSelectors[label]))
      if (label === 'Diff') {
        actions.push(waitFor('.diff-scope-trigger'))
        actions.push(clickSelector('.diff-scope-trigger'))
        actions.push(waitFor('[data-diff-choice="workspace"]'))
        actions.push(clickSelector('[data-diff-choice="workspace"]'))
      }
      if (label === 'Artifacts') {
        actions.push(waitFor('.surface-content-artifacts .artifact-toolbar'))
        actions.push({ type: 'click', scope: '.surface-content-artifacts', match: { tag: 'button', text: '新建作品', contains: true }, afterMs: 180 })
        actions.push(waitFor('[role="menu"]'))
        actions.push(clickMenu('新建文档'))
        actions.push(waitFor('[role="dialog"]'))
        actions.push(escape())
      }
      if (label === '源代码管理') {
        actions.push(waitFor('.sc-file-name'))
        actions.push(clickSelector('.sc-file-name'))
      }
    }
    actions.push(clickTitle('添加 Surface', '.right-surface-panel'))
    actions.push(waitFor('[role="menu"]'))
    actions.push(clickMenu('历史侧边会话'))
    actions.push(waitFor('.side-chat-history-modal'))
    actions.push(escape())
    actions.push({ type: 'click', selector: '.sidebar [data-remote-session]', afterMs: 350 })
    return actions
  }

  async function fuzz({ seed, maxSteps }) {
    const random = mulberry32(seed)
    await reset()
    const initial = await check()
    if (initial.violation) {
      return { seed, violation: initial, steps: [], minimized: [], coverage: await evaluate(COVERAGE_SCRIPT) }
    }
    const trace = []
    const coverage = new Set(await evaluate(COVERAGE_SCRIPT))
    const collectCoverage = async () => {
      for (const entry of await evaluate(COVERAGE_SCRIPT)) coverage.add(entry)
    }
    const guided = guidedActions()
    const guidedMisses = []
    for (let index = 0; index < guided.length; index++) {
      const action = guided[index]
      trace.push(action)
      const performed = await perform(action)
      if (!performed) guidedMisses.push({ index, action })
      await collectCoverage()
      const invariant = await check()
      if (invariant.violation) {
        const minimized = await shrink(trace)
        return { seed, violation: invariant, failedAtStep: index, steps: trace.length, minimized, reproSteps: formatReproSteps(minimized), original: trace, coverage: [...coverage].sort(), guidedMisses }
      }
    }
    for (let step = 0; step < maxSteps; step++) {
      const { candidates, inputs, viewport } = await evaluate(CANDIDATE_SCRIPT)
      const roll = random()
      let action = null
      if (roll < 0.08 && candidates.length >= 2) {
        // rapid back-and-forth switching burst across two hot controls
        const first = pickWeighted(candidates, random)
        const second = pickWeighted(candidates, random)
        action = {
          type: 'switch_burst',
          targets: [
            { selector: first.selector, match: first.meta },
            { selector: second.selector, match: second.meta },
            { selector: first.selector, match: first.meta },
            { selector: second.selector, match: second.meta }
          ],
          gap: 15,
          afterMs: 85
        }
      } else if (roll < 0.15 && candidates.length > 0) {
        // rapid multi-click on one target
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 2 + Math.floor(random() * 2), gap: 12, afterMs: 90 }
      } else if (roll < 0.22 && candidates.length > 0) {
        // open/close race across the exit animation window
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 2, gap: 150, afterMs: 110 }
      } else if (roll < 0.32 && inputs.length > 0) {
        const target = inputs[Math.floor(random() * inputs.length)]
        action = { type: 'type', selector: target.selector, match: target.meta, text: WEIRD_TEXT[Math.floor(random() * WEIRD_TEXT.length)], submit: random() < 0.5, afterMs: 70 }
      } else if (roll < 0.37) {
        action = { type: 'key', key: ['Escape', 'Tab', 'Enter', 'Backspace'][Math.floor(random() * 4)], afterMs: 60 }
      } else if (roll < 0.41 && candidates.length > 0) {
        const target = pickWeighted(candidates, random)
        action = { type: 'rightclick', selector: target.selector, match: target.meta, afterMs: 70 }
      } else if (roll < 0.44) {
        action = { type: 'coords', x: Math.floor(random() * viewport.width), y: Math.floor(random() * viewport.height), count: 1, afterMs: 60 }
      } else if (candidates.length > 0) {
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 1, afterMs: roll < 0.55 ? 30 : 55 }
      } else {
        action = { type: 'key', key: 'Tab', afterMs: 60 }
      }
      trace.push(action)
      await perform(action)
      await collectCoverage()
      const invariant = await check()
      if (invariant.violation) {
        const minimized = await shrink(trace)
        return { seed, violation: invariant, failedAtStep: guided.length + step, steps: trace.length, minimized, reproSteps: formatReproSteps(minimized), original: trace, coverage: [...coverage].sort(), guidedMisses }
      }
    }
    return { seed, violation: null, steps: trace.length, minimized: [], reproSteps: [], finalInvariant: await check(), coverage: [...coverage].sort(), guidedMisses }
  }

  return { fuzz, reset, check, dispose: () => win.webContents.removeListener('console-message', onConsole) }
}

async function shrinkSequence(actions, predicate, maxReplays = 70) {
  if (actions.length <= 1 || maxReplays <= 0) return actions.slice()
  let replays = 0
  const fails = async (candidate) => {
    replays++
    return Boolean(await predicate(candidate))
  }
  let current = actions.slice()
  // Fast suffix probe: many UI bugs only depend on the last few actions.
  for (const tail of [1, 2, 3, 5, 8]) {
    if (current.length > tail && replays < maxReplays) {
      const suffix = current.slice(-tail)
      if (await fails(suffix)) {
        current = suffix
        break
      }
    }
  }
  // Deterministic ddmin over action indices.
  let granularity = 2
  while (current.length >= 2 && replays < maxReplays) {
    const chunkSize = Math.ceil(current.length / granularity)
    let reduced = false
    for (let start = 0; start < current.length && replays < maxReplays; start += chunkSize) {
      const candidate = current.slice(0, start).concat(current.slice(start + chunkSize))
      if (candidate.length === 0) continue
      if (await fails(candidate)) {
        current = candidate
        granularity = Math.max(2, granularity - 1)
        reduced = true
        break
      }
    }
    if (!reduced) {
      if (granularity >= current.length) break
      granularity = Math.min(current.length, granularity * 2)
    }
  }
  // Final 1-minimal single-action pruning pass.
  let changed = true
  while (changed && current.length > 1 && replays < maxReplays) {
    changed = false
    for (let index = 0; index < current.length && replays < maxReplays; index++) {
      const candidate = current.slice(0, index).concat(current.slice(index + 1))
      if (candidate.length === 0) continue
      if (await fails(candidate)) {
        current = candidate
        changed = true
        break
      }
    }
  }
  return current
}

function describeActionTarget(action) {
  const m = action.match || {}
  return m.aria || m.title || m.text || action.selector || '元素'
}

function formatReproSteps(actions) {
  return actions.map((action, index) => {
    const step = index + 1
    if (action.type === 'switch_burst') {
      const names = (action.targets || []).slice(0, 2).map(describeActionTarget)
      return `${step}. 快速来回切换点击「${names.join('」↔「')}」`
    }
    if (action.type === 'click') {
      const count = action.count || 1
      const label = describeActionTarget(action)
      return count > 1 ? `${step}. 连续点击 ${count} 次「${label}」(间隔 ${action.gap || 20}ms)` : `${step}. 点击「${label}」`
    }
    if (action.type === 'rightclick') return `${step}. 右键点击「${describeActionTarget(action)}」`
    if (action.type === 'type') {
      const preview = JSON.stringify(String(action.text || '').slice(0, 40))
      return `${step}. 在「${describeActionTarget(action)}」输入 ${preview}${action.submit ? ' 并按回车' : ''}`
    }
    if (action.type === 'key') return `${step}. 按键 ${action.key}`
    if (action.type === 'coords') return `${step}. 点击坐标 (${action.x}, ${action.y})`
    if (action.type === 'wait') return `${step}. 等待 ${action.selector}`
    return `${step}. ${action.type}`
  })
}

function pickWeighted(candidates, random) {
  const weighted = candidates.map((candidate) => ({ candidate, weight: candidate.hot ? 4 : 1 }))
  const total = weighted.reduce((sum, item) => sum + item.weight, 0)
  let pick = random() * total
  for (const item of weighted) {
    pick -= item.weight
    if (pick <= 0) return item.candidate
  }
  return weighted[weighted.length - 1].candidate
}

module.exports = { createEngine, mulberry32, WEIRD_TEXT, shrinkSequence, formatReproSteps }
