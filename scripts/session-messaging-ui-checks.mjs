/**
 * DOM-level checks for the cross-session messaging UI. Each function is serialized into the Electron
 * window, so it must stay self-contained: no imports, no closures over this module.
 */

async function waitFor(pick, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = pick()
    if (found) return found
    if (Date.now() > deadline) throw new Error('timed out waiting for the UI')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function textOf(selector) {
  const node = document.querySelector(selector)
  return node ? (node.textContent || '').trim() : ''
}

// Each exercise runs in the window as a bare function body, so its helpers travel with it.
export const helperSource = `const waitFor = ${waitFor.toString()};const textOf = ${textOf.toString()};`

export async function exerciseContainer() {
  const header = await waitFor(() => document.querySelector('.session-messaging-header'), 5000)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const initial = {
    switchOn: Boolean(document.querySelector('.session-messaging-toggle.is-on')),
    hint: textOf('.session-messaging-header-hint'),
    grants: Array.from(document.querySelectorAll('.session-message-grant-row')).map((n) => (n.textContent || '').trim())
  }
  // One-click stop: the header may only report it after the host answered the request.
  const stop = Array.from(header.querySelectorAll('button')).find((b) => (b.textContent || '').includes('停止全部'))
  stop.click()
  const afterStop = await waitFor(() => {
    const hint = textOf('.session-messaging-header-hint')
    return hint.includes('已发出停止') ? hint : null
  }, 5000)
  const revoke = document.querySelector('.session-message-grant-row button')
  revoke.click()
  await waitFor(() => (window.__revoked.length > 0 ? true : null), 5000)
  return { initial, afterStop, revoked: window.__revoked.slice() }
}

export async function exerciseEmpty() {
  await waitFor(() => document.querySelector('.session-messaging-toggle'), 5000)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const before = { switchOn: Boolean(document.querySelector('.session-messaging-toggle.is-on')), hint: textOf('.session-messaging-header-hint') }
  document.querySelector('.session-messaging-toggle').click()
  // The explanation lands in the container's status line, not in the header hint.
  const after = await waitFor(() => {
    const note = textOf('[role="status"]')
    return note.includes('第一次允许') ? note : null
  }, 5000)
  return { before, after, switchedOn: Boolean(document.querySelector('.session-messaging-toggle.is-on')) }
}

export async function exerciseDialog() {
  await waitFor(() => document.querySelector('[role="dialog"]'), 5000)
  const title = textOf('#session-message-grant-title')
  const buttons = Array.from(document.querySelectorAll('[role="dialog"] button'))
  const labels = buttons.map((b) => (b.textContent || '').trim())
  const once = buttons.find((b) => (b.textContent || '').trim() === '仅本次')
  once.click()
  await waitFor(() => (window.__decisions.length > 0 ? true : null), 5000)
  return { title, labels, decisions: window.__decisions.slice() }
}

export async function exerciseBadge() {
  const badge = await waitFor(() => document.querySelector('.session-message-badge'), 5000)
  const label = (badge.textContent || '').trim()
  badge.click()
  await waitFor(() => (window.__opened.length > 0 ? true : null), 5000)
  return { label, opened: window.__opened.slice() }
}

export async function exerciseCard() {
  const card = await waitFor(() => document.querySelector('.session-message-card'), 5000)
  return { text: (card.textContent || '').trim() }
}
