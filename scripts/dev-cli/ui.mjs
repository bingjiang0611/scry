import { rm, writeFile } from 'node:fs/promises'
import { consoleData, currentConsole } from './ui-actions.mjs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { assertWritableTarget, isIdentityAlive, loadInstance } from './registry.mjs'
import { DevCliError, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_NOT_FOUND, EXIT_UNKNOWN_TIMEOUT, resolveCallerPath } from './protocol.mjs'

// These legacy smoke helpers are runtime JS; checking their transitive sources under
// the CLI tsconfig would also check code outside the CLI's ownership boundary.
const [{ createAppDriver }, { connectCdp }, { aimNativeUiPointer, nativeUiPointer }] = await Promise.all([
  import(new URL('../app-driving.mjs', import.meta.url).href),
  import(new URL('../electron-security-cdp.mjs', import.meta.url).href),
  import(new URL('../native-ui-pointer.mjs', import.meta.url).href)
])

/** @typedef {{repoRoot: string, id: string, timeoutMs?: number}} UiOptions */
/** @typedef {UiOptions & {selector?: string, text?: string, index?: number}} PointerOptions */
/** @typedef {{id: string, type: string, url: string, title: string, webSocketDebuggerUrl: string}} Target */
/** @typedef {{send: (method: string, params?: Record<string, unknown>) => Promise<any>, on: (listener: (event: {method: string, params: any}) => void) => () => void, close: () => void}} Cdp */

export const uiProof = /** @type {const} */ ('ui-pointer')

/** @param {UiOptions} options */
export function uiRecord({ repoRoot, id }) {
  const record = loadInstance(repoRoot, id)
  const registered = /** @type {{root?: string, workspace?: string, runtimeRoot?: string, userDataDir?: string}} */ (record.paths)
  const paths = { root: registered?.root ?? /** @type {string|undefined} */ (record.root),
    workspace: registered?.workspace ?? /** @type {string|undefined} */ (record.workspace),
    runtimeRoot: registered?.runtimeRoot ?? /** @type {string|undefined} */ (record.runtimeRoot) }
  if (!paths.root) throw new DevCliError('Instance has no registered root', { code: 'instance_root_missing', exitCode: EXIT_ENV_NOT_READY })
  assertWritableTarget(paths.root)
  const userData = registered?.userDataDir ?? record.userDataDir
  if (typeof userData === 'string') assertWritableTarget(userData)
  return { record, paths }
}

/** @param {string} url @param {string[]} roots */
function isRendererUrl(url, roots) {
  try {
    const location = new URL(url)
    if (location.protocol !== 'file:' || location.search) return false
    const file = fileURLToPath(location)
    return roots.some(root => file === join(root, 'out/renderer/index.html'))
  } catch { return false }
}

/** Keep a stalled CDP request from blocking the CLI indefinitely. @template T @param {Promise<T>} request @param {number} ms @param {string} label */
export async function bounded(request, ms, label) {
  let timer
  try {
    return await Promise.race([request, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DevCliError(`${label} timed out`, {
        code: 'cdp_timeout', exitCode: EXIT_UNKNOWN_TIMEOUT, retryable: true
      })), ms)
    })])
  } finally { clearTimeout(timer) }
}

/** @param {Cdp} cdp @param {Target} target */
function makeSession(cdp, target) {
  /** @param {string} expression @param {number} [timeoutMs] */
  const evaluate = async (expression, timeoutMs = 30_000) => {
    const response = await bounded(cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }), timeoutMs, 'Runtime.evaluate')
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    }
    const result = response.result
    return result?.unserializableValue ?? result?.value
  }
  /** @param {string} methodPath @param {unknown[]} [args] @param {number} [timeoutMs] */
  const rpc = (methodPath, args = [], timeoutMs) => {
    const parts = methodPath.split('.')
    if (!parts.every(part => /^[a-zA-Z_$][\w$]*$/.test(part))) throw new TypeError('Invalid preload method path')
    return evaluate(`(async () => {
      const path = ${JSON.stringify(parts)};
      let receiver = window.scry;
      for (const segment of path.slice(0, -1)) {
        if (!Object.hasOwn(receiver, segment)) throw new Error('Unknown preload namespace: ' + segment);
        receiver = receiver[segment];
      }
      const key = path.at(-1);
      if (!Object.hasOwn(receiver, key) || typeof receiver[key] !== 'function') throw new Error('Unknown preload method: ' + key);
      return await Reflect.apply(receiver[key], receiver, ${JSON.stringify(args)});
    })()`, timeoutMs)
  }
  let driver
  return { cdp, target, evaluate, rpc,
    driver: () => driver ??= createAppDriver({ cdp, evaluate, label: 'scry-dev' }),
    cleanup: async () => { if (driver) await rm(driver.captures, { recursive: true, force: true }) }
  }
}

/** @typedef {ReturnType<typeof makeSession>} UiSession */
/** @template T @param {string} repoRoot @param {string} id @param {(session: UiSession) => Promise<T>} fn @param {number} [budgetMs] * @param {AbortSignal} [signal] */
export async function withUiSession(repoRoot, id, fn, budgetMs = Infinity, signal) {
  signal?.throwIfAborted()
  const deadline = Date.now() + budgetMs
  const remaining = (/** @type {number} */ cap) => Math.max(1, Math.min(cap, deadline - Date.now()))
  const { record, paths } = uiRecord({ repoRoot, id })
  const owner = /** @type {import('./registry.mjs').ProcessIdentity|undefined} */ (record.app)
  if (['stopped', 'destroyed', 'app-crashed', 'stopping'].includes(record.state) || (owner && !isIdentityAlive(owner))) {
    throw new DevCliError('Registered Electron process is not running', { code: 'app_not_running', exitCode: EXIT_NOT_FOUND })
  }
  const port = /** @type {{port?: number}} */ (record.cdp)?.port ?? /** @type {number|undefined} */ (record.cdpPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DevCliError('Instance has no registered CDP port', { code: 'cdp_not_ready', exitCode: EXIT_ENV_NOT_READY })
  }
  const roots = [paths.runtimeRoot, record.repoRoot ?? repoRoot].filter(Boolean)
  let targets
  try {
    const deadlineSignal = AbortSignal.timeout(Math.ceil(remaining(3_000)))
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    targets = await response.json()
  } catch (error) {
    throw new DevCliError(`CDP discovery failed: ${error.message}`, { code: 'cdp_not_ready', exitCode: EXIT_ENV_NOT_READY, retryable: true })
  }
  const matches = Array.isArray(targets) ? targets.filter(target => target?.type === 'page' && target.title === 'Scry' &&
    isRendererUrl(target.url, roots) && /^[\w-]+$/.test(target.id) &&
    ['127.0.0.1', 'localhost', '[::1]'].some(host => target.webSocketDebuggerUrl === `ws://${host}:${port}/devtools/page/${target.id}`)) : []
  if (matches.length !== 1) throw new DevCliError('Expected exactly one registered Scry renderer', {
    code: 'cdp_target_mismatch', exitCode: EXIT_ENV_NOT_READY, retryable: matches.length === 0, details: { matches: matches.length }
  })
  const [target] = matches
  const socket = connectCdp(`ws://127.0.0.1:${port}/devtools/page/${target.id}`)
  const abort = () => socket.close()
  const cdp = { ...socket, send: (method, params = {}) => {
    signal?.throwIfAborted()
    return bounded(socket.send(method, params), remaining(30_000), method)
  } }
  const session = makeSession(cdp, target)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    const identity = await session.evaluate(`({ title: document.title, url: location.href, preload: typeof window.scry?.conversations?.read === 'function' })`, 3_000)
    if (identity?.title !== 'Scry' || identity.url !== target.url || !identity.preload) {
      throw new DevCliError('Scry renderer or preload not ready', { code: 'cdp_renderer_mismatch', exitCode: EXIT_ENV_NOT_READY, retryable: true })
    }
    return await fn(session)
  } finally {
    signal?.removeEventListener('abort', abort)
    cdp.close()
    await session.cleanup()
  }
}

/** Serialized into the renderer; queries ordinary DOM and nested open shadow roots. */
function lookup(selector, text, index) {
  const roots = [/** @type {Document|ShadowRoot} */ (document)]
  for (const root of roots) for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot) roots.push(node.shadowRoot)
  }
  const parts = (selector || 'button, a, [role="button"], [role="option"], [role="menuitem"], input, textarea').split(' >>> ')
  let search = roots
  let nodes = []
  for (const part of parts) {
    nodes = search.flatMap(root => [...root.querySelectorAll(part)])
    search = nodes.map(node => node.shadowRoot).filter(Boolean)
  }
  return nodes.filter(node => !text || [node.textContent, node.getAttribute('aria-label'), node.getAttribute('title'), node.getAttribute('data-item-path')]
    .some(value => value?.includes(text)))[index]
}

/** @param {Pick<PointerOptions, 'selector'|'text'|'index'>} options */
function lookupExpr({ selector, text, index = 0 }) {
  if (!selector && !text) throw new TypeError('A selector or text is required')
  if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('Invalid target index')
  return `(${lookup.toString()})(${JSON.stringify(selector ?? null)}, ${JSON.stringify(text ?? null)}, ${index})`
}

/** @param {UiSession} session @param {string} expr @param {number} [timeoutMs] */
export async function waitUi(session, expr, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const result = await session.evaluate(expr, Math.max(1, deadline - Date.now()))
    if (result) return result
    await delay(Math.max(0, Math.min(50, deadline - Date.now())))
  } while (Date.now() < deadline)
  throw new DevCliError('UI state did not appear before deadline', { code: 'ui_wait_timeout', exitCode: EXIT_UNKNOWN_TIMEOUT, details: { expr } })
}

/** @typedef {{predicate: string, error: string}} ClickGuard */
/** @param {UiSession} session @param {Pick<PointerOptions,'selector'|'text'|'index'|'timeoutMs'> & {clickGuard?: ClickGuard}} options @param {'click'|'dblclick'|'hover'|'focus'} action */
export async function pointer(session, options, action) {
  const expr = lookupExpr(options)
  const timeoutMs = options.timeoutMs ?? 10_000
  const deadline = Date.now() + timeoutMs
  const marker = `data-scry-dev-${randomUUID()}`
  const marked = `[${marker}]`
  try {
    const target = await waitUi(session, `(() => {
      const el = ${expr};
      if (!el || el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert]')) return null;
      el.setAttribute(${JSON.stringify(marker)}, '');
      return { tag: el.tagName, text: (el.textContent ?? '').trim().slice(0, 120), label: el.getAttribute('aria-label') };
    })()`, timeoutMs)
    const remaining = Math.max(1, deadline - Date.now())
    let point
    if (action === 'hover') {
      point = await session.evaluate(`(${nativeUiPointer.toString()})(${JSON.stringify(marked)}, ${JSON.stringify({ timeoutMs: remaining, scroll: true })})`, remaining + 100)
      await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    } else {
      point = await aimNativeUiPointer(session.cdp, session.evaluate, marked, remaining)
      const driver = session.driver()
      const state = async () => session.evaluate(`(() => {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return { receipt: window.__nativeUiPointerReceipt, focused: Boolean(active?.hasAttribute(${JSON.stringify(marker)})) };
      })()`)
      const guardKey = JSON.stringify(marker)
      const guard = options.clickGuard
      const guardError = () => new DevCliError(guard?.error ?? 'Pointer target changed', { code: 'ui_click_target_changed', exitCode: EXIT_GUARDRAIL })
      if (guard) {
        const ready = await session.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(marked)});
          const allowed = ${guard.predicate};
          if (!allowed(el)) return false;
          const key = ${guardKey};
          const detach = () => window.removeEventListener('click', listener, true);
          const listener = event => {
            if (event.isTrusted) detach();
            let passed = false;
            try { passed = event.isTrusted && event.composedPath().includes(el) && allowed(el); }
            finally {
              if (event.isTrusted) window[key].passed = passed;
              if (!passed) { event.preventDefault(); event.stopImmediatePropagation(); }
            }
          };
          const timer = setTimeout(() => { detach(); delete window[key]; el.removeAttribute(key); }, 5000);
          window[key] = { remove() { detach(); clearTimeout(timer); } };
          window.addEventListener('click', listener, true);
          return true;
        })()`, Math.max(1, deadline - Date.now()))
        if (!ready) throw guardError()
      }
      await driver.mouseClick(1, point)
      if (guard) {
        const passed = await session.evaluate(`window[${guardKey}]?.passed ?? null`)
        if (passed === false) throw guardError()
        if (passed !== true) throw new DevCliError('Guarded click outcome could not be verified', { code: 'ui_click_unknown', exitCode: EXIT_UNKNOWN_TIMEOUT })
      }
      const first = await state()
      if (!first?.receipt?.trusted || !first.receipt.targetMatched || (action === 'focus' && !first.focused)) {
        throw new DevCliError('Real pointer did not hit/focus the intended target', { code: 'ui_pointer_mismatch', details: { target, state: first } })
      }
      if (action === 'dblclick') {
        const next = await aimNativeUiPointer(session.cdp, session.evaluate, marked, Math.max(1, deadline - Date.now()))
        if (next.x !== point.x || next.y !== point.y) throw new Error('Double-click target moved after its first click')
        await driver.mouseClick(2, next)
        const receipt = (await state())?.receipt
        if (!receipt?.trusted || !receipt.targetMatched) throw new Error('Second pointer dispatch did not hit the double-click target')
      }
    }
    return { action, proofChannel: uiProof, target: { ...target, ...point }, ok: true }
  } finally {
    await session.evaluate(`(() => {
      (${lookup.toString()})(${JSON.stringify(marked)}, null, 0)?.removeAttribute(${JSON.stringify(marker)});
      const guard = window[${JSON.stringify(marker)}];
      guard?.remove?.();
      delete window[${JSON.stringify(marker)}];
    })()`, 1_000).catch(() => {})
  }
}

/** @param {PointerOptions} options */
export const uiClick = options => withUiSession(options.repoRoot, options.id, session => pointer(session, options, 'click'))
/** @param {PointerOptions} options */
export const uiDblclick = options => withUiSession(options.repoRoot, options.id, session => pointer(session, options, 'dblclick'))
/** @param {PointerOptions} options */
export const uiHover = options => withUiSession(options.repoRoot, options.id, session => pointer(session, options, 'hover'))

/** @param {string} combo @param {NodeJS.Platform} [platform] */
export function parseUiKey(combo, platform = process.platform) {
  const parts = combo.split('+').map(part => part.trim().toLowerCase())
  const last = parts.pop()
  const primary = platform === 'darwin' ? 4 : 2
  const masks = { cmd: primary, command: primary, meta: 4, super: 4, ctrl: 2, control: 2, shift: 8, alt: 1, option: 1 }
  let modifiers = 0
  for (const part of parts) {
    if (!Object.hasOwn(masks, part) || modifiers & masks[part]) throw new TypeError(`Invalid key combo: ${combo}`)
    modifiers |= masks[part]
  }
  const special = { enter: ['Enter', 13], escape: ['Escape', 27], tab: ['Tab', 9], backspace: ['Backspace', 8],
    delete: ['Delete', 46], space: ['Space', 32], arrowup: ['ArrowUp', 38], arrowdown: ['ArrowDown', 40],
    arrowleft: ['ArrowLeft', 37], arrowright: ['ArrowRight', 39], home: ['Home', 36], end: ['End', 35] }
  let key, code, windowsVirtualKeyCode
  if (Object.hasOwn(special, last)) {
    [code, windowsVirtualKeyCode] = special[last]
    key = code === 'Space' ? ' ' : code
  } else if (/^[a-z0-9]$/.test(last)) {
    key = modifiers & 8 ? last.toUpperCase() : last
    code = /^[0-9]$/.test(last) ? `Digit${last}` : `Key${last.toUpperCase()}`
    windowsVirtualKeyCode = last.toUpperCase().charCodeAt(0)
  } else throw new TypeError(`Invalid key combo: ${combo}`)
  const commands = last === 'v' && (modifiers === primary || modifiers === 2 || modifiers === 4)
    ? ['paste']
    : last === 'a' && modifiers === primary ? ['selectAll'] : undefined
  return { key, code, windowsVirtualKeyCode, modifiers, ...(commands ? { commands } : {}) }
}

/** @param {UiSession} session @param {string} combo */
export async function pressKey(session, combo) {
  const { commands, ...key } = parseUiKey(combo)
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, ...(commands ? { commands } : {}) })
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  return { action: 'key', proofChannel: uiProof, ok: true, combo, ...key, ...(commands ? { commands } : {}) }
}

/** @param {UiSession} session @param {{text: string, selector: string, index?: number, clear?: boolean, timeoutMs?: number, clickGuard?: ClickGuard}} options */
export async function typeText(session, { text, selector, index, clear, timeoutMs, clickGuard }) {
  const focus = await pointer(session, { selector, index, timeoutMs, clickGuard }, 'focus')
  if (clear) {
    await pressKey(session, 'Cmd+A')
    await pressKey(session, 'Backspace')
  }
  if (text) await session.cdp.send('Input.insertText', { text })
  return { ...focus, action: 'type' }
}

/** @param {UiOptions & {text: string, selector: string, index?: number, clear?: boolean}} options */
export const uiType = options => withUiSession(options.repoRoot, options.id, session => typeText(session, options))
/** @param {UiOptions & {combo: string}} options */
export const uiKey = options => withUiSession(options.repoRoot, options.id, session => pressKey(session, options.combo))

/** @param {UiOptions & {width: number, height: number}} options */
export async function uiResize({ repoRoot, id, width, height }) {
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('Invalid window dimensions')
  return withUiSession(repoRoot, id, async ({ cdp, target }) => {
    const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: target.id })
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width, height } })
    const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId })
    return { action: 'resize', proofChannel: uiProof, ok: bounds?.width === width && bounds?.height === height, bounds }
  })
}

/** @param {UiOptions} options */
export async function uiReload({ repoRoot, id, timeoutMs = 10_000 }) {
  return withUiSession(repoRoot, id, async session => {
    const before = await session.evaluate('performance.timeOrigin')
    const ready = `document.title === 'Scry' && location.href === ${JSON.stringify(session.target.url)} &&
      typeof window.scry?.conversations?.read === 'function' && performance.timeOrigin !== ${JSON.stringify(before)} && performance.timeOrigin`
    /** @param {number} ms */
    const observe = async ms => {
      const end = Date.now() + ms
      do {
        try {
          const timeOrigin = await session.evaluate(ready, Math.max(1, end - Date.now()))
          if (timeOrigin) return timeOrigin
        } catch (error) {
          if (!/context|navigat|cdp_timeout/i.test(`${error.code} ${error.message}`)) throw error
        }
        await delay(Math.max(0, Math.min(50, end - Date.now())))
      } while (Date.now() < end)
      return null
    }
    const start = Date.now()
    await pressKey(session, 'Cmd+R')
    let after = await observe(Math.min(1_000, timeoutMs / 2))
    const deviations = []
    if (!after) {
      deviations.push('reload_fallback_page_reload')
      await session.cdp.send('Page.reload')
      after = await observe(Math.max(0, start + timeoutMs - Date.now()))
    }
    if (!after) throw new DevCliError('Renderer did not reload before deadline', {
      code: 'ui_reload_timeout', exitCode: EXIT_UNKNOWN_TIMEOUT, details: { before, deviations }
    })
    return { action: 'reload', proofChannel: uiProof, ok: true, before, after, deviations }
  })
}

/** @param {PointerOptions & {expr?: string, gone?: boolean}} options */
export const uiWait = ({ repoRoot, id, selector, text, index, expr, gone, timeoutMs }) => withUiSession(repoRoot, id, async session => {
  const expression = expr ?? `Boolean((${lookupExpr({ selector, text, index })})?.checkVisibility({ visibilityProperty: true }))`
  const value = await waitUi(session, `(async () => ${gone ? '!' : ''}(await (${expression})))()`, timeoutMs)
  return { action: 'wait', proofChannel: uiProof, ok: true, value }
})

/** @param {UiOptions & {outPath: string, full?: boolean}} options */
export const uiScreenshot = ({ repoRoot, id, outPath, full }) => withUiSession(repoRoot, id, async ({ cdp }) => {
  const { cssContentSize } = full ? await cdp.send('Page.getLayoutMetrics') : {}
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!full,
    ...(cssContentSize ? { clip: { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 } } : {}) })
  const path = resolveCallerPath(outPath)
  assertWritableTarget(path)
  const png = Buffer.from(data, 'base64')
  await writeFile(path, png)
  return { action: 'screenshot', proofChannel: uiProof, ok: true, path, bytes: png.length, full: !!full }
})

/** @param {UiOptions & {selector?: string, maxText?: number}} options */
export const uiSnapshot = ({ repoRoot, id, selector, maxText = 4_000 }) => withUiSession(repoRoot, id, async session => {
  if (!Number.isSafeInteger(maxText) || maxText < 0) throw new TypeError('Invalid snapshot maxText')
  const state = await session.evaluate(`(() => {
    const root = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.body'};
    if (!root) throw new Error('Snapshot scope not found');
    const describe = n => ({ tag: n.tagName, role: n.getAttribute('role'), label: n.getAttribute('aria-label') ?? (n.innerText || n.title || '').trim().slice(0, 160), disabled: n.matches(':disabled, [aria-disabled="true"]') });
    const visible = query => [...root.querySelectorAll(query)].filter(n => n.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      && [...n.getClientRects()].some(r => r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth));
    const text = root.innerText ?? root.textContent ?? '';
    return { viewport: {width: innerWidth, height: innerHeight, devicePixelRatio}, title: document.title, url: location.href,
      activeConversation: document.querySelector('main.conversation-chat')?.dataset.conversationId ?? null,
      projects: [...document.querySelectorAll('.sb-proj-head[data-project-path]')].map(n => ({ cwd: n.dataset.projectPath, ...describe(n) })),
      controls: visible('button, a, textarea, select, input, [role="button"], [role="option"]').slice(0, 200).map(describe),
      notices: visible('[role="alert"], [role="status"], .toast, .composer-attention, .conversation-history-notice').slice(0, 100).map(describe),
      text: text.slice(0, ${maxText}), textTruncated: text.length > ${maxText} };
  })()`)
  const logs = await consoleData(uiRecord({ repoRoot, id }).paths.root, () => currentConsole(session), 0, 'error')
  return { action: 'snapshot', proofChannel: uiProof, ok: true, ...state, consoleErrors: logs.count, consoleCoverage: logs.coverage,
    consoleGaps: logs.gaps, retainedWindowOnly: logs.retainedWindowOnly }
})

/** @param {UiOptions & {expr: string}} options */
export const uiEval = ({ repoRoot, id, expr, timeoutMs }) => withUiSession(repoRoot, id, async session => ({
  proofChannel: 'cdp-eval', value: await session.evaluate(`(async () => await (${expr}))()`, timeoutMs)
}))

/** @param {UiOptions & {methodPath: string, args?: unknown[]}} options */
export const uiRpc = ({ repoRoot, id, methodPath, args, timeoutMs }) => withUiSession(repoRoot, id, async session => ({
  proofChannel: 'preload-rpc', value: await session.rpc(methodPath, args, timeoutMs)
}))

export { uiConsole, uiSelectProject, uiNewChat, uiSelectProvider, uiSelectModel, uiSend, uiAnswer } from './ui-actions.mjs'
