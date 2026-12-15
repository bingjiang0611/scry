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
  const button = label => Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(label))
  const select = async label => (await waitFor(() => button(label), 5000)).click()
  const current = async text => waitFor(() => textOf('.collab-member[aria-current]').includes(text), 5000)
  await select('Agents')
  await current('修复重复计数')
  const tree = document.querySelector('.collab-tree')
  if (tree.scrollWidth > tree.clientWidth || tree.clientWidth > document.querySelector('[data-owner]').clientWidth) {
    throw new Error('collaboration tree overflow')
  }
  for (const row of tree.querySelectorAll('.collab-member')) {
    const glyph = row.querySelector('.provider-glyph')
    const name = row.querySelector('.collab-info strong')
    if (!glyph?.clientWidth || glyph.clientWidth >= name.clientWidth || name.clientWidth < 60 ||
        row.scrollWidth > row.clientWidth || row.clientHeight > 110) throw new Error('unreadable collaboration member')
  }
  await select('检查重试逻辑')
  await current('检查重试逻辑')
  await select('补充回归测试')
  await current('补充回归测试')
  await select('返回主会话')
  await current('修复重复计数')
  await select('停止协作')
  await waitFor(() => !button('停止协作') && window.__stops.length && textOf('.collab-tree').includes('停止中'), 5000)
  if (window.__opened.join() !== 'sess-b,native-c,sess-a' || window.__stops.join() !== 'sess-a:root' || window.__restored !== 3) {
    throw new Error('wrong navigation, stop target or split restore')
  }
  return { opened: window.__opened, stopped: window.__stops, restored: window.__restored }
}

export async function exerciseRoots() {
  const button = label => Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(label))
  const select = async label => (await waitFor(() => button(label), 5000)).click()
  const current = async text => waitFor(() => textOf('.collab-member[aria-current]').includes(text), 5000)
  await select('Agents')
  await current('修复重复计数')
  await select('旧协作')
  await waitFor(() => button('停止协作')?.disabled && window.__grantRoots.includes('older'), 5000)
  await current('旧协作')
  await waitFor(() => button('停止协作') && !button('停止协作').disabled && button('新协作'), 5000)
  const before = window.__grantRoots.length
  if (typeof window.__notify !== 'function') throw new Error('missing collaboration listener')
  window.__notify(['sess-other'])
  await waitFor(() => window.__grantRoots.length > before && textOf('.collab-member[aria-current]').includes('旧协作'), 5000)
  if (typeof window.__invalidateOlder !== 'function') throw new Error('missing root invalidation')
  window.__invalidateOlder()
  await waitFor(() => window.__grantRoots.at(-1) === 'auto' && window.__grantRoots.filter(item => item === 'older').length >= 2 &&
    textOf('.collab-member[aria-current]').includes('修复重复计数') &&
    button('停止协作') && !button('停止协作').disabled, 5000)
  await select('停止协作')
  await waitFor(() => window.__stops.join() === 'sess-a:newer' && !button('停止协作'), 5000)
  return { grants: window.__grantRoots, stops: window.__stops }
}

export async function exerciseSingleColumn() {
  const button = label => Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(label))
  const select = async label => (await waitFor(() => button(label), 5000)).click()
  const current = async text => waitFor(() => textOf('.collab-member[aria-current]').includes(text), 5000)
  await select('Agents')
  await current('修复重复计数')
  await select('检查重试逻辑')
  await waitFor(() => window.__hidden === 1 && !document.querySelector('.agents-workbench') &&
    document.querySelector('[data-owner]')?.dataset.owner === 'sess-b', 5000)
  await select('返回主会话')
  await waitFor(() => window.__hidden === 2 && !document.querySelector('.agents-workbench') &&
    document.querySelector('[data-owner]')?.dataset.owner === 'sess-a', 5000)
  if (window.__opened.join() !== 'sess-b,sess-a') throw new Error('wrong single-column navigation')
  return { opened: window.__opened, hidden: window.__hidden, restored: window.__restored }
}

export async function exerciseEmpty() {
  await waitFor(() => document.querySelector('[data-owner]'), 5000)
  if (document.querySelector('button,[role=dialog],[role=switch]')) throw new Error('solo session must be quiet')
  return { empty: true }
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
