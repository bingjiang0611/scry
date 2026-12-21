import assert from 'node:assert/strict'

export async function exerciseQuota({ cdp, evaluate, countQueries }) {
  const wait = (condition) => evaluate(`(async () => {
    const end = Date.now() + 8000;
    while (!(${condition})) {
      if (Date.now() > end) throw new Error('Quota state not reached: ' + ${JSON.stringify(condition)});
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  })()`)
  const click = async (selector) => {
    const target = `document.querySelector(${JSON.stringify(selector)})`
    await wait(`(() => { const n = ${target}; if (!n) return false; const r = n.getBoundingClientRect();
      return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()`)
    const point = await evaluate(`(() => { const r = ${target}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point })
    }
  }
  const trigger = '.tb-statusbar button[aria-label="Agent 额度"]'
  const panel = '.quota-quick[role="dialog"]'
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const editor = '.runtime-composer textarea'

  await wait(`${q(trigger)} && ${q(editor)}`)
  assert.equal(await evaluate(`${q(trigger)}.getAttribute('aria-expanded')`), 'false')
  await click(editor)
  await cdp.send('Input.insertText', { text: 'keep this unsent draft' })
  const readDraft = () => evaluate(`${q(editor)}.value`)
  assert.equal(await readDraft(), 'keep this unsent draft')
  assert.equal(countQueries(), 0, 'opening a conversation must not query quota')

  for (const theme of ['light', 'dark']) {
    await click('.sb-settings')
    await click(`.settings-pane .segmented button:nth-child(${theme === 'light' ? 1 : 2})`)
    await wait(`document.documentElement.dataset.theme === '${theme}'`)
    await click('.settings-modal [aria-label="关闭设置"]')
    await wait(`!${q('.settings-modal')}`)
    const before = countQueries()
    await click(trigger)
    await wait(`${q(panel)}?.textContent.includes('暂无可用的 Agent 额度，请稍后刷新重试。')`)
    assert.ok(countQueries() > before, 'opening the popover must requery')
    assert.doesNotMatch(await evaluate(`${q(panel)}.textContent`), /测试环境不查询真实账号/)
    assert.doesNotMatch(await evaluate(`${q(panel)}.textContent`), /0%/)
    assert.equal(await evaluate(`(() => {
      const t = ${q(trigger)}.getBoundingClientRect(); const p = ${q(panel)}.getBoundingClientRect();
      return p.top >= t.bottom && p.left >= 0 && p.right <= innerWidth && p.bottom <= innerHeight;
    })()`), true, 'popover is below trigger and in bounds')
    await wait(`${q(panel)}.contains(document.activeElement)`)
    assert.equal(await readDraft(), 'keep this unsent draft')
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await wait(`!${q(panel)} && document.activeElement === ${q(trigger)}`)
  }

  await click(trigger)
  await click(editor)
  await wait(`!${q(panel)}`)
  await click(trigger)
  const refresh = `${panel} button[aria-label="刷新额度"][aria-disabled="false"]`
  await wait(`${q(refresh)} != null`)
  const beforeRefresh = countQueries()
  await click(refresh)
  await wait(`${q(refresh)} != null && ${q(panel)}?.textContent.includes('暂无可用的 Agent 额度，请稍后刷新重试。')`)
  assert.ok(countQueries() > beforeRefresh, 'manual refresh must requery')
  const afterRefresh = countQueries()
  await click('.quota-quick-footer button')
  await wait(`!${q(panel)} && ${q('.quota-page h1')}?.textContent === 'Agent 额度' && ${q('.quota-page .quota-body')}?.textContent.includes('暂无可用的 Agent 额度，请稍后刷新重试。')`)
  assert.ok(countQueries() > afterRefresh, 'detail page must requery')
  await click('.aux-back-btn')
  await wait(`${q(editor)}?.value === 'keep this unsent draft'`)
  console.log(JSON.stringify({ quota: 'isolated daemon, no real accounts', themes: ['light', 'dark'], draftPreserved: true,
    close: ['outside', 'Escape'], refresh: true, detailAndReturn: true }))
}
