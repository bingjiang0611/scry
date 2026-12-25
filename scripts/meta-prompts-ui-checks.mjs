// Used by the existing isolated Electron UI runner, including the normal macOS gate.
// The nav also renders a non-button pill element, so the Meta Prompts entry is located by its
// accessible name instead of its position in the list.
export async function exerciseMetaPrompts(contents, win, clipboard, screenshotPrefix) {
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const read = async expression => {
    const result = await contents.executeJavaScript(`(async () => {
      try { return { ok: true, value: await (${expression}) } }
      catch (error) { return { ok: false, error: String(error.stack ?? error) } }
    })()`)
    if (!result.ok) throw new Error(`Meta Prompts: ${result.error}`)
    return result.value
  }
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await read(expression)) return
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    const state = await read(`({ body: document.querySelector('.mp-body')?.textContent, editorBody: document.querySelector('.mp-editor-modal textarea')?.value, search: document.querySelector('.mp-search input')?.value, storage: localStorage.getItem('scry.meta-prompts.v1'), notice: document.querySelector('.mp-notice')?.textContent, inputEvents: window.__metaInputEvents, focused: document.activeElement?.outerHTML.slice(0, 180) })`)
    throw new Error(`Meta Prompts DOM condition timed out: ${expression.slice(0, 160)}; state=${JSON.stringify(state)}`)
  }
  const clickNode = async (expression, label) => {
    await wait(`(${expression}) != null`)
    const point = await read(`(() => {
      const node = (${expression});
      if (!node) throw new Error('Missing control: ' + ${JSON.stringify(label)});
      const r = node.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      // Failure-only evidence: what was hit, where the control was and the viewport, so an
      // obscured control can be told apart from one clipped below a scroll container.
      if (!node.contains(hit)) throw new Error('Control is obscured: ' + ${JSON.stringify(label)} + ' ' + JSON.stringify({
        rect: r.toJSON(), point: { x, y }, viewport: [innerWidth, innerHeight], screen: [screen.width, screen.height, screen.availHeight],
        hit: hit?.outerHTML.slice(0, 300) ?? null,
        scrollers: [...document.querySelectorAll('.mp-editor-fields, .modal, .modal-overlay')].map(el => ({ cls: el.className, rect: el.getBoundingClientRect().toJSON(), scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }))
      }));
      return { x, y };
    })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const click = selector => clickNode(`document.querySelector(${JSON.stringify(selector)})`, selector)
  const clickMetaPromptsNav = async () => {
    if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
      await click('.sb-workbench-toggle')
      await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
    }
    return clickNode(`Array.from(document.querySelectorAll('.sb-nav .sb-navitem')).find(node => node.textContent.trim() === 'Meta Prompts')`, 'Meta Prompts nav item')
  }
  const type = async (selector, text) => {
    await click(selector)
    const field = `document.querySelector(${JSON.stringify(selector)})`
    await wait(`${field} === document.activeElement`)
    // Native click/edit commands are asynchronous. Do not let a late Backspace
    // erase newly inserted text, or send insertion to the previously focused field.
    if (await read(`${field}.value.length > 0`)) {
      contents.selectAll()
      await wait(`${field}.selectionStart === 0 && ${field}.selectionEnd === ${field}.value.length`)
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
      await wait(`${field}.value === ''`)
    }
    await contents.insertText(text)
    await wait(`${field}.value === ${JSON.stringify(text)}`)
  }
  // Regression: a native click may select the textarea before ModalFrame's first
  // animation frame. That frame must not steal focus back to the title input.
  const openNew = async () => {
    await read('window.__holdModalFrame()')
    await click('.mp-header .btn:not(.quiet)')
    await wait(`document.querySelector('.mp-editor-modal input') === document.activeElement`)
    await click('.mp-editor-modal textarea')
    await wait(`document.querySelector('.mp-editor-modal textarea') === document.activeElement`)
    await read('window.__releaseModalFrame()')
    check(await read(`document.activeElement === document.querySelector('.mp-editor-modal textarea')`), 'Modal frame stole native textarea focus after its first frame')
  }
  const save = async () => {
    await click('.mp-editor-modal button[type="submit"]')
    await wait(`!document.querySelector('.mp-editor-modal')`)
  }
  const title = '先写方案，再开始实现'
  const body = '  先不要修改代码。\n\n<script>literal only</script>\n\n' + '检查调用链，给出最小方案与验证依据。\n'.repeat(45)
  await wait(`document.querySelector('.mp-detail > .empty-state') && document.querySelector('.mp-header')`)
  check(await read(`!document.body.textContent.includes('收藏')`), 'Favorites must not appear')
  check(await read(`document.querySelector('[aria-label="主要视图"]').textContent.indexOf('MCP') < document.querySelector('[aria-label="主要视图"]').textContent.indexOf('Meta Prompts')`), 'Entry is not below MCP')
  await openNew()
  check(await read(`document.querySelector('.mp-editor-modal button[type="submit"]').disabled`), 'Empty prompts must not be saved')
  await type('.mp-editor-modal input', title)
  await type('.mp-editor-modal textarea', body)
  await wait(`document.querySelector('.mp-editor-modal textarea')?.value === ${JSON.stringify(body)}`)
  await save()
  await wait(`document.querySelector('.mp-body')?.textContent === ${JSON.stringify(body)}`)
  check(await read(`document.querySelector('.mp-body script') === null`), 'Prompt markup was executed or rendered as HTML')
  check(await read(`JSON.parse(localStorage.getItem('scry.meta-prompts.v1'))[0].body === ${JSON.stringify(body)}`), 'Save did not persist exact body')
  await new Promise(resolve => { contents.once('did-finish-load', resolve); contents.reload() })
  await wait(`document.querySelector('.mp-body')?.textContent === ${JSON.stringify(body)}`)

  await read(`(() => {
    window.__metaInputEvents = [];
    for (const type of ['focusin', 'keydown', 'keyup', 'beforeinput', 'input']) document.addEventListener(type, event => {
      if (!event.target.matches?.('.mp-search input')) return;
      window.__metaInputEvents.push({ type, key: event.key, inputType: event.inputType, data: event.data, value: event.target.value });
      if (window.__metaInputEvents.length > 40) window.__metaInputEvents.shift();
    }, true);
  })()`)
  await type('.mp-search input', 'literal')
  await wait(`document.querySelectorAll('.mp-row').length === 1`)
  const unmatchedQuery = 'not  found'
  const noResult = '.mp-detail > .empty-state'
  await type('.mp-search input', unmatchedQuery)
  await wait(`document.querySelectorAll('.mp-row').length === 0 && document.querySelector('${noResult} [aria-live=polite]')?.textContent.includes(${JSON.stringify(`「${unmatchedQuery}」`)})`)
  check(await read(`document.activeElement === document.querySelector('.mp-search input') && document.activeElement.value === ${JSON.stringify(unmatchedQuery)}`), 'No results stole focus or normalized the query')
  await click(`${noResult} .empty-state-actions button`)
  await wait(`document.querySelector('.mp-body')?.textContent === ${JSON.stringify(body)}`)
  check(await read(`document.activeElement === document.querySelector('.mp-search input') && document.activeElement.value === '' && !document.querySelector('${noResult}')`), 'Clear search did not restore the prompt and input focus')
  await click('.mp-detail-footer .btn.primary')
  await wait(`document.querySelector('[role="status"]')?.textContent.includes('已复制')`)
  check(clipboard.readText() === body, 'Copied text differs from the saved body')

  for (const [width, height] of [[1200, 850], [1024, 653]]) {
    win.setContentSize(width, height)
    await wait(`innerWidth === ${width} && innerHeight === ${height}`)
    await click('[aria-label="编辑提示词"]')
    await type('.mp-editor-modal textarea', '未保存的修改')
    await click('[aria-label="关闭提示词编辑器"]')
    await wait(`document.querySelector('.mp-discard')`)
    await click('.mp-discard .btn:not(.danger)')
    await wait(`!document.querySelector('.mp-discard')`)
    check(await read(`document.querySelector('.mp-editor-modal textarea').value === '未保存的修改'`), 'Continue editing lost the unsaved draft')
    await click('[aria-label="关闭提示词编辑器"]')
    await wait(`document.querySelector('.mp-discard')`)
    await click('.mp-discard .btn.danger')
    await wait(`!document.querySelector('.mp-editor-modal')`)
    check(await read(`document.querySelector('.mp-body').textContent === ${JSON.stringify(body)}`), 'Discard changed persisted body')
  }

  await click('[aria-label="编辑提示词"]')
  await type('.mp-editor-modal input', '先写方案，再开始实现（修订）')
  await save()
  await wait(`document.querySelector('.mp-detail h2')?.textContent.includes('修订')`)
  if (screenshotPrefix) {
    await wait(`!document.querySelector('.mp-notice')`)
    for (const theme of ['dark', 'light']) {
      await read(`document.documentElement.dataset.theme = '${theme}'`)
      await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      require('node:fs').writeFileSync(screenshotPrefix + '-' + theme + '.png', (await contents.capturePage()).toPNG())
    }
    win.hide()
  }
  await click('.mp-detail-footer .btn:not(.primary)')
  await wait(`document.querySelector('[aria-label="当前草稿"]')`)
  check(await read(`document.querySelector('[aria-label="当前草稿"]').value === ${JSON.stringify('原有任务，不要覆盖\n\n' + body)}`), 'Insert overwrote the existing draft or altered text')
  check(await read(`document.querySelector('#meta-fixture').dataset.sends === '0'`), 'Insert unexpectedly sent a message')
  await clickMetaPromptsNav()
  await wait(`document.querySelector('.mp-body')`)
  await click('[aria-label="删除提示词"]')
  await wait(`document.querySelector('.mp-delete-modal')`)
  await click('.mp-delete-modal .btn.danger')
  await wait(`document.querySelector('.mp-detail > .empty-state') && document.querySelectorAll('.mp-row').length === 0`)
  check(await read(`localStorage.getItem('scry.meta-prompts.v1') === '[]'`), 'Deletion was not saved')
  await read(`localStorage.setItem('scry.meta-prompts.v1', '{broken')`)
  await new Promise(resolve => { contents.once('did-finish-load', resolve); contents.reload() })
  await wait(`document.querySelector('.meta-prompts-view > .empty-state[role=alert]')`)
  check(await read(`document.querySelector('.mp-header .btn:not(.quiet)').disabled && localStorage.getItem('scry.meta-prompts.v1') === '{broken'`), 'Corrupt data was overwritten or allowed editing')
  await read(`window.__showModalCloseButtons()`)
  await wait(`document.activeElement?.id === 'close-enabled'`)
  check(await read(`document.activeElement.className === 'modal-x capabilities-close'`), 'Close button lost its local class or forwarded ref')
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  contents.sendInputEvent({ type: 'char', keyCode: '\r' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await wait(`document.querySelector('#close-buttons').dataset.closed === '1'`)
  await click('#close-disabled')
  // The following native click and counter read also settle the disabled click.
  await click('#close-glyph')
  await wait(`document.querySelector('#close-buttons').dataset.closed === '2'`)
  check(await read(`document.querySelector('#close-buttons').dataset.submitted === '0'`), 'Close button submitted its containing form')
  check(await read(`document.querySelector('#close-glyph').textContent === '×' && !document.querySelector('#close-glyph svg')`), 'Close button changed the existing glyph variant')
  if (screenshotPrefix) {
    for (const theme of ['dark', 'light']) {
      await read(`document.documentElement.dataset.theme = '${theme}'`)
      await read(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
      require('node:fs').writeFileSync(screenshotPrefix + '-close-buttons-' + theme + '.png', (await contents.capturePage()).toPNG())
    }
  }
  return { nativeCoordinateActions: true, storageReload: true, plainText: true, search: true, clipboardExact: true, discard: true, shortWindowDiscard: true, continueEditing: true, edit: true, draftPreserved: true, notSent: true, deletion: true, corruptDataProtected: true, modalCloseButton: { forwardedRef: true, keyboardActivation: true, disabled: true, nonSubmitting: true, glyphPreserved: true } }
}

// Full App wiring, with its real main/preload and an isolated smoke Provider.
export async function exerciseMetaPromptsApp(cdp, evaluate) {
  const wait = async expression => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await evaluate(`Boolean(${expression})`)) return
      await new Promise(resolve => setTimeout(resolve, 16))
    }
    throw new Error(`Full App Meta Prompts condition timed out: ${expression}`)
  }
  const clickNode = async (expression, label) => {
    const point = await evaluate(`(() => {
      const node = (${expression});
      if (!node) throw new Error('Missing App control: ' + ${JSON.stringify(label)});
      const r = node.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!node.contains(document.elementFromPoint(x, y))) throw new Error('App control obscured');
      return { x, y };
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }
  const click = selector => clickNode(`document.querySelector(${JSON.stringify(selector)})`, selector)
  const clickMetaPromptsNav = async () => {
    if (await evaluate(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
      await click('.sb-workbench-toggle')
      await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
    }
    return clickNode(`Array.from(document.querySelectorAll('.sb-nav .sb-navitem')).find(node => node.textContent.trim() === 'Meta Prompts')`, 'Meta Prompts nav item')
  }
  const body = '完整 App 回归：保留草稿，不发送。\n\n纯文本提示词。'
  const draft = '原有草稿'
  await wait(`document.querySelector('textarea[aria-label="描述任务"]') && Array.from(document.querySelectorAll('.sb-navitem')).some(node => node.textContent.includes('Meta Prompts'))`)
  await click('textarea[aria-label="描述任务"]')
  await cdp.send('Input.insertText', { text: draft })
  await wait(`document.querySelector('textarea[aria-label="描述任务"]').value === ${JSON.stringify(draft)}`)
  await clickMetaPromptsNav()
  await wait(`document.querySelector('.mp-detail > .empty-state')`)
  await click('.mp-header .btn:not(.quiet)')
  await wait(`document.querySelector('.mp-editor-modal input') === document.activeElement`)
  await cdp.send('Input.insertText', { text: '真实 App 接线检查' })
  await click('.mp-editor-modal textarea')
  await cdp.send('Input.insertText', { text: body })
  await click('.mp-editor-modal button[type="submit"]')
  await wait(`document.querySelector('.mp-body')?.textContent === ${JSON.stringify(body)}`)
  await click('.mp-detail-footer .btn.primary')
  await wait(`document.querySelector('[role="status"]')?.textContent.includes('已复制')`)
  await click('.mp-detail-footer .btn:not(.primary)')
  await wait(`document.querySelector('textarea[aria-label="描述任务"]')?.value === ${JSON.stringify(draft + '\n\n' + body)}`)
  const runs = await evaluate('window.scry.activeRuns()')
  if (runs.length !== 0) throw new Error('Inserting a prompt started a Provider')
  await wait(`document.activeElement === document.querySelector('textarea[aria-label="描述任务"]')`)
  return { body, appNavigation: true, nativeClipboardReceipt: true, selectedDraftPreserved: true, noProviderStarted: true, composerFocused: true }
}
