const json = JSON.stringify

/** The managed conversation row's own button; the hover actions are its siblings. */
export const conversationRowSelector = id => `.sidebar [data-conversation-id=${json(id)}]`

async function rowPoint({ cdp, evaluate }, id) {
  const selector = conversationRowSelector(id)
  const point = await evaluate(`(() => { const row=document.querySelector(${json(selector)})?.closest('.sb-sess-row'); if(!row) return null; row.scrollIntoView({block:'nearest'}); const r=row.getBoundingClientRect(); return {x:Math.round(r.left+12),y:Math.round(r.top+r.height/2)} })()`)
  if (!point) throw new Error('conversation row is not in the sidebar: ' + id)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  return point
}

/** Hover reveals the row actions exactly like the native session rows. */
export async function clickConversationAction({ cdp, evaluate, wait, click }, id, kind) {
  const selector = `[data-conversation-act="${kind}"][data-conversation-action-for=${json(id)}]`
  await rowPoint({ cdp, evaluate }, id)
  await wait(() => evaluate(`(() => { const n=document.querySelector(${json(selector)}); if(!n) return false; const r=n.getBoundingClientRect(); return n.contains(document.elementFromPoint(Math.round(r.left+r.width/2),Math.round(r.top+r.height/2))) })()`), `hover reveals conversation ${kind} action`)
  await click(selector)
}

/** Archiving closes the active conversation. Reopen that exact archived owner from Settings. */
export async function archiveAndOpenConversation(driver, id) {
  const { evaluate, wait, click } = driver
  const row = conversationRowSelector(id)
  const view = `#main-pane .unified-conversation[data-conversation-id=${json(id)}]`
  await wait(() => evaluate(`Boolean(document.querySelector(${json(view)}))`), 'archive target selected')
  await clickConversationAction(driver, id, 'archive')
  await wait(() => evaluate(`!document.querySelector(${json(row)}) && !document.querySelector('#main-pane .unified-conversation')`),
    'archiving hides the row and closes the active conversation')
  await click('#sidebar-pane .sb-settings')
  await click('.settings-modal [role="tab"][id$="-archived-tab"]')
  await click(`.settings-modal [data-open-archived-conversation=${json(id)}]`)
  await wait(() => evaluate(`(() => {
    const view = document.querySelector(${json(view)})
    const archived = view?.querySelector('[data-conversation-state="archived"]')
    return !document.querySelector('.settings-modal') && !document.querySelector('.unified-delete') &&
      !document.querySelector(${json(row)}) && archived?.querySelector('[aria-label="删除统一对话"]')?.disabled === false
  })()`), 'Settings closes and exposes the archived owner without restoring it or starting deletion')
}

/** Right-click opens the same rename menu the session rows use. */
export async function openConversationContextMenu({ cdp, evaluate, wait }, id) {
  const point = await rowPoint({ cdp, evaluate }, id)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'right', buttons: 2, clickCount: 1, ...point })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'right', buttons: 0, clickCount: 1, ...point })
  await wait(() => evaluate("document.querySelector('.sb-session-menu .mitem') != null"), 'conversation context menu')
}
