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
  '你好，世界\u000b'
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

  const root = document.getElementById('root')
  const text = normalize(document.body?.innerText)
  const errBoundary = Boolean(document.querySelector('.err-boundary'))
  const whiteScreen = !root || root.childElementCount === 0 || (!text && dialogs.length === 0) || errBoundary
  const errors = (window.__monkeyErrors || []).slice(0, 5)
  const violation = whiteScreen || errors.length > 0 || duplicateDialogs.length > 0 || duplicateCards.length > 0
  return {
    violation,
    whiteScreen,
    errBoundary,
    errors,
    duplicateDialogs,
    duplicateCards,
    dialogTitles: [...dialogGroups.keys()],
    cardCount: cards.length,
    textLength: text.length
  }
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
        const nodes = [...document.querySelectorAll('button, a[href], summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], select, input, textarea, [contenteditable="true"]')].filter(visible)
        el = nodes.find((node) => {
          const text = (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
          return node.tagName.toLowerCase() === match.tag && (match.id ? node.id === match.id : true) &&
            (match.aria ? node.getAttribute('aria-label') === match.aria : true) &&
            (match.title ? node.getAttribute('title') === match.title : true) &&
            (match.text ? text === match.text : true)
        }) || null
      }
      if (!visible(el)) return { found: false }
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const rect = el.getBoundingClientRect()
      return { found: true, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
    })()`)
  }

  async function dispatchClick(x, y, count, gap) {
    for (let index = 0; index < count; index++) {
      win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: index + 1 })
      win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: index + 1 })
      if (index + 1 < count) await sleep(gap)
    }
  }

  async function perform(action) {
    if (action.type === 'click') {
      const target = await resolveTarget(action)
      if (!target.found) return false
      await dispatchClick(target.x, target.y, action.count || 1, action.gap || 20)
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
    if (actions.length <= 1 || maxReplays <= 0) return actions
    let replays = 0
    const fails = async (candidate) => {
      if (candidate.length === 0) {
        const result = await runReplay([], true)
        replays++
        return result.failed
      }
      replays++
      const result = await runReplay(candidate, true)
      return result.failed
    }
    let current = actions.slice()
    // deterministic ddmin over action indices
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
    // final single-action pass for a 1-minimal trace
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

  async function fuzz({ seed, maxSteps }) {
    const random = mulberry32(seed)
    await reset()
    const initial = await check()
    if (initial.violation) {
      return { seed, violation: initial, steps: [], minimized: [] }
    }
    const trace = []
    for (let step = 0; step < maxSteps; step++) {
      const { candidates, inputs, viewport } = await evaluate(CANDIDATE_SCRIPT)
      const roll = random()
      let action = null
      if (roll < 0.06 && candidates.length > 0) {
        // rapid multi-click on one target
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 2 + Math.floor(random() * 2), gap: 12, afterMs: 90 }
      } else if (roll < 0.14 && candidates.length > 0) {
        // open/close race across the exit animation window
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 2, gap: 150, afterMs: 110 }
      } else if (roll < 0.22 && inputs.length > 0) {
        const target = inputs[Math.floor(random() * inputs.length)]
        action = { type: 'type', selector: target.selector, match: target.meta, text: WEIRD_TEXT[Math.floor(random() * WEIRD_TEXT.length)], afterMs: 70 }
      } else if (roll < 0.27) {
        action = { type: 'key', key: ['Escape', 'Tab', 'Enter', 'Backspace'][Math.floor(random() * 4)], afterMs: 60 }
      } else if (roll < 0.30) {
        action = { type: 'coords', x: Math.floor(random() * viewport.width), y: Math.floor(random() * viewport.height), count: 1, afterMs: 60 }
      } else if (candidates.length > 0) {
        const target = pickWeighted(candidates, random)
        action = { type: 'click', selector: target.selector, match: target.meta, count: 1, afterMs: roll < 0.40 ? 30 : 55 }
      } else {
        action = { type: 'key', key: 'Tab', afterMs: 60 }
      }
      trace.push(action)
      await perform(action)
      const invariant = await check()
      if (invariant.violation) {
        const minimized = await shrink(trace)
        return { seed, violation: invariant, failedAtStep: step, steps: trace.length, minimized, original: trace }
      }
    }
    return { seed, violation: null, steps: trace.length, minimized: [], finalInvariant: await check() }
  }

  return { fuzz, reset, check, dispose: () => win.webContents.removeListener('console-message', onConsole) }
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

module.exports = { createEngine, mulberry32, WEIRD_TEXT }
