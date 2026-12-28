import assert from 'node:assert/strict'

// The ordinary draft and the persistent project conversation must survive
// each other. Only the two explicit send clicks may reach the smoke Provider.
export async function exerciseProjectChat({ cdp, evaluate, fixture, wait, click, key, read, settled, inputs }) {
  const json = JSON.stringify
  const head = `.sidebar .sb-proj-head[data-project-path=${json(fixture.workspace)}]`
  const row = `.sb-proj-row:has(> .sb-proj-head[data-project-path=${json(fixture.workspace)}])`
  const toggle = `${row} .sb-proj-toggle`
  const plus = `${row} .sb-proj-new`
  const editor = 'textarea[aria-label="描述任务"]'
  const q = selector => `document.querySelector(${json(selector)})`
  const selected = `${q('.conversation-chat')}?.dataset.conversationId`
  const value = `${q(editor)}?.value`
  const expectUI = (condition, label) => wait(() => evaluate(condition), label)
  const ordinary = 'desktop remote ordinary project thread'
  const main = 'desktop remote main project goal'
  const type = async text => {
    await click(editor)
    await cdp.send('Input.insertText', { text })
    await expectUI(`${value} === ${json(text)}`, 'draft stored in its own composer')
  }
  const newChat = async () => {
    const point = await evaluate(`(() => { const r=${q(head)}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2} })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await click(plus)
    await expectUI(`!${selected} && ${q(head)}.classList.contains('on') && ${q(editor)} && !${q(editor)}.disabled`, 'ordinary project composer')
  }
  await expectUI(`Boolean(${q(head)} && ${q(toggle)} && ${q(plus)} && ${q('.sidebar-resizer')})`, 'all project controls')
  const divider = await evaluate(`(() => {const r=${q('.sidebar-resizer')}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`)
  const mouse = event => cdp.send('Input.dispatchMouseEvent', event)
  await mouse({ type: 'mouseMoved', ...divider })
  await mouse({ type: 'mousePressed', ...divider, button: 'left', clickCount: 1 })
  await mouse({ type: 'mouseMoved', x: 120, y: divider.y, button: 'left', buttons: 1 })
  await mouse({ type: 'mouseReleased', x: 120, y: divider.y, button: 'left', clickCount: 1 })
  await expectUI(`${q('.sidebar-resizer')}.getAttribute('aria-valuenow') === '190' && ${q(head)}.querySelector('.pname').clientWidth > 0`, 'readable project at minimum width')
  await newChat()
  await type(ordinary)
  await click(toggle)
  await expectUI(`${q(toggle)}.getAttribute('aria-expanded') === 'false' && document.activeElement === ${q(toggle)}`, 'collapse leaves focus on the arrow')
  assert.equal(await evaluate(value), ordinary)
  await key('Tab', 'Tab', 9)
  await expectUI(`document.activeElement === ${q(head)}`, 'Tab reaches the project name')
  await key('Enter', 'Enter', 13)
  const rootId = await expectUI(selected, 'open the project by keyboard')
  const isRoot = `${selected} === ${json(rootId)} && ${q(head)}?.getAttribute('aria-current') === 'page'`
  await expectUI(`${isRoot} && Boolean(${q('[data-status="project-main"]')}?.innerText.includes('工作线程'))`, 'visible project guidance')
  assert.equal((await read(evaluate, rootId)).summary.projectMain, true)
  assert.equal(await evaluate(`${q(toggle)}.getAttribute('aria-expanded')`), 'false')
  assert.equal(await evaluate(value), '')
  await type(main)
  await click(toggle)
  await expectUI(`${q(toggle)}.getAttribute('aria-expanded') === 'true' && ${isRoot}`, 'expand without opening a different conversation')
  await key(' ', 'Space', 32)
  await expectUI(`${q(toggle)}.getAttribute('aria-expanded') === 'false' && ${isRoot}`, 'Space only folds the threads')
  await key('Enter', 'Enter', 13)
  await expectUI(`${q(toggle)}.getAttribute('aria-expanded') === 'true' && ${isRoot}`, 'Enter reopens the threads')
  await newChat()
  await expectUI(`${value} === ${json(ordinary)}`, 'the ordinary unsent draft is intact')
  assert.equal(inputs(fixture).length, 0, 'navigation must not start a Provider run')
  await click('button.send:not(:disabled)')
  const threadId = await expectUI(`${selected} && ${selected} !== ${json(rootId)} && ${selected}`, 'ordinary first send opens its own thread')
  assert.equal(Boolean((await settled(evaluate, threadId, 1)).summary.projectMain), false)
  await click(head)
  await expectUI(`${isRoot} && ${value} === ${json(main)}`, 'project draft survived ordinary send')
  const before = await evaluate('performance.timeOrigin')
  await cdp.send('Page.enable')
  await cdp.send('Page.reload', { ignoreCache: true })
  await wait(async () => {
    try { return await evaluate(`performance.timeOrigin !== ${before} && ${isRoot} && ${value} === ${json(main)}`) }
    catch (error) {
      if (/context.*destroyed|Cannot find.*context|Inspected target navigated/i.test(String(error))) return false
      throw error
    }
  }, 'same project and draft after renderer reload')
  const thread = `.sidebar [data-conversation-id=${json(threadId)}]`
  await click(`${thread} .sb-sesstext`)
  await expectUI(`${selected} === ${json(threadId)} && ${value} === ''`, 'thread click opens the exact conversation')
  await click(head)
  await expectUI(`${isRoot} && ${value} === ${json(main)}`, 'project click returns to the same conversation')
  assert.equal(await evaluate(`Boolean(${q(`.sidebar [data-conversation-id=${json(rootId)}]`)})`), false, 'main must not duplicate a work thread')
  assert.equal(inputs(fixture).length, 1)
  await click('.conversation-chat button.send:not(:disabled)')
  const page = await settled(evaluate, rootId, 1)
  assert.equal(page.summary.projectMain, true)
  const rootRow = `.sidebar [data-conversation-id=${json(rootId)}]`
  await click(`${thread} .sb-sesstext`)
  await expectUI(`${selected} === ${json(threadId)}`, 'leave the completed project')
  await click('.sb-activity-toggle')
  await expectUI(`Boolean(${q(rootRow)})`, 'project result is reachable in Activity')
  assert.equal(await evaluate(`Boolean(${q(`[data-conversation-act="pin"][data-conversation-action-for=${json(rootId)}]`)})`), false,
    'Activity must not offer a separate pin for the project conversation')
  await click(`${rootRow} .sb-sesstext`)
  await expectUI(`${selected} === ${json(rootId)} && ${q(rootRow)}?.getAttribute('aria-current') === 'true'`, 'Activity returns to the project conversation')
  await click('.sb-activity-toggle')
  await expectUI(`${isRoot} && Boolean(${q(thread)}) && !${q(rootRow)}`, 'project stays out of the ordinary thread list')
  assert.deepEqual(inputs(fixture).map(input => input.prompt), [ordinary, main])
  return { projectChat: true, rootId, threadId, nativeKeyboard: true, minimumWidth: true, draftAfterReload: true, providerInvocations: 2 }
}
