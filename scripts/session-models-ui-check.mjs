export async function exerciseSessionModels(contents, screenshotPath, managedOnly = false) {
  const read = async (expression) => {
    const result = await contents.executeJavaScript(`(async () => {
      try { return { ok: true, value: await (${expression}) }; }
      catch (error) { return { ok: false, error: String(error) }; }
    })()`)
    if (!result.ok) throw new Error(`Session model expression failed: ${expression.slice(0, 500)}; ${result.error}`)
    return result.value
  }
  const wait = async (expression) => {
    const deadline = Date.now() + 5000
    while (!await read(expression)) {
      if (Date.now() > deadline) throw new Error(`Session models: timed out: ${expression}; ${await read('document.body.innerText')}`)
      await read('new Promise(resolve => requestAnimationFrame(resolve))')
    }
  }
  const click = async (selector) => {
    const pointOf = `(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) throw new Error('Missing model control: ' + ${JSON.stringify(selector)});
      node.scrollIntoView({ block: 'nearest' });
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      return { x, y };
    })()`
    contents.sendInputEvent({ type: 'mouseMove', ...await read(pointOf) })
    try {
      await wait(`(() => { const point = ${pointOf}; return document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(point.x, point.y)) })()`)
    } catch (error) {
      throw new Error(`${error.message}; geometry=${JSON.stringify(await read(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); const r = node.getBoundingClientRect(); return { rect: r.toJSON(), node: node.outerHTML, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.outerHTML } })()`))}`)
    }
    const point = await read(pointOf)
    contents.sendInputEvent({ type: 'mouseMove', ...point })
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const pickSession = async (text) => {
    const index = await read(`[...document.querySelectorAll('.sb-sess')].findIndex(node => node.textContent.includes(${JSON.stringify(text)}))`)
    if (index < 0) throw new Error(`Missing session ${text}`)
    await click(`.sb-sess-row:nth-child(${index + 1} of .sb-sess-row) .sb-sess`)
  }
  const modelIs = (id) => `document.querySelector('.model-effort-model')?.textContent === ${JSON.stringify(id)}`
  const chooseModel = async (id) => {
    await click('[aria-label="选择 Model 与 Effort"]')
    await wait(`document.querySelector('.model-effort-current-model') != null`)
    await click('[aria-label^="选择 Model，"]')
    await wait(`document.querySelectorAll('.model-effort-list [role="option"]').length === 3`)
    await click(`.model-effort-list [role="option"]:nth-child(${id === 'model-1' ? 2 : 3})`)
    await wait(modelIs(id))
    await click('[aria-label="选择 Model 与 Effort"]')
    await wait(`document.querySelector('.model-effort-popover') == null`)
  }
  const send = async (text) => {
    await click('textarea[aria-label="描述任务"]')
    await wait(`document.activeElement === document.querySelector('textarea[aria-label="描述任务"]')`)
    await contents.insertText(text)
    await wait(`document.querySelector('textarea').value === ${JSON.stringify(text)} && !document.querySelector('.send').disabled`)
    await click('.send')
  }
  const requests = `JSON.parse(document.querySelector('#model-state').textContent).requests`
  const deliveries = `JSON.parse(document.querySelector('#model-state').textContent).deliveredSessions`
  contents.focus()
  await wait(`document.querySelector('.sb-proj-new') != null`)
  await click('.sb-proj-new')
  await wait(`document.querySelector('[aria-label="选择 Model 与 Effort"]')?.disabled === false`)
  if (managedOnly) {
    await click('.clibtn')
    await wait(`document.querySelector('.climenu [data-agent-id="pi:rotom"]') != null`)
    await click('.climenu [data-agent-id="pi:rotom"]')
    await wait(`document.querySelector('.clibtn').dataset.agentId === 'pi:rotom'`)
    await chooseModel('model-1')
    await send('Managed Pi model memory')
    await wait(`document.querySelector('.unified-conversation') != null && ${requests}.length === 1`)
    await wait(modelIs('model-1'))
    if (!await read(`${requests}[0].model.id === 'model-1' && ${requests}[0].agentProfileId === 'pi:aaaaaaaaaaaaaaaa'`)) {
      throw new Error('Managed Pi first send lost the selected model or registered profile')
    }
    await click('#capture-first')
    await click('#finish-first')
    await wait(`document.querySelector('.turn-live-status[role=status]') == null && ${modelIs('model-1')}`)
    await read(`(async () => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const file = new File([png, new Uint8Array(1700000)], 'large.png', { type: 'image/png' });
      const transfer = new DataTransfer(); transfer.items.add(file);
      document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    })()`)
    await wait(`document.querySelector('.draft-attachments img')?.naturalWidth === 1`)
    await click('#lose-managed-send')
    await send('Frozen original image request')
    const attempts = `JSON.parse(document.querySelector('#model-state').textContent).managedAttempts`
    await wait(`document.querySelector('.conversation-recovery[data-pending-state="unresolved"]') != null`)
    if (!await read(`${attempts}.length === 2 && ${requests}.length === 1 && ${attempts}[1].imageBytes[0] > 2000000`)) {
      throw new Error('Unknown image submission was retried automatically or lost its image')
    }
    const button = (label) => `(() => { document.querySelectorAll('#pending-action').forEach(node => node.removeAttribute('id')); const node = [...document.querySelectorAll('.conversation-recovery button')].find(node => node.textContent === ${JSON.stringify(label)}); if (node) node.id = 'pending-action'; return Boolean(node) })()`
    await wait(button('核对状态'))
    await click('#pending-action')
    await wait(button('继续原发送'))
    if (!await read(`${attempts}.length === 2 && ${requests}.length === 1`)) throw new Error('Checking receipt resent the message')
    await click('textarea[aria-label="描述任务"]')
    await contents.insertText('Keep my newer draft')
    await click('#pending-action')
    await wait(`${attempts}.length === 3 && ${requests}.length === 2 && document.querySelector('.conversation-recovery') == null`)
    if (!await read(`(() => { const a = ${attempts}; return JSON.stringify(a[1]) === JSON.stringify(a[2]) && document.querySelector('textarea').value === 'Keep my newer draft' && ${requests}[1].model.id === 'model-1' })()`)) {
      throw new Error('Explicit continuation changed the frozen command, lost model memory, or overwrote the new draft')
    }
    return { managedPiModelRetained: true, explicitImageContinuation: true, requests: await read(requests) }
  }
  await chooseModel('model-1')
  await click('[aria-label="选择 Model 与 Effort"]')
  const effortField = 'select.model-effort-current-effort'
  await wait(`document.querySelector(${JSON.stringify(effortField)})?.options.length === 2`)
  await read(`(() => {
    const field = document.querySelector(${JSON.stringify(effortField)})
    field.value = 'high'
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await wait(`document.querySelector(${JSON.stringify(effortField)})?.selectedOptions[0]?.textContent === 'High'`)
  await wait(`document.querySelector('.model-effort-effort')?.textContent === 'High'`)
  await click('[aria-label="选择 Model 与 Effort"]')
  await send('Conversation one')
  await wait(`${requests}.length === 1 && document.querySelector('.turn-live-status[role=status]') != null`)
  await click('#capture-first')
  await wait(`document.querySelector('.sb-sess') != null && ${modelIs('model-1')}`)
  await click('.sb-new')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && ${modelIs('model-1')}`)
  await chooseModel('model-2')
  await send('Conversation two')
  await wait(`${requests}.length === 2 && document.querySelectorAll('.sb-sess').length === 2`)
  await click('.sb-new')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && ${modelIs('model-2')}`)
  await pickSession('Conversation one')
  await wait(`document.querySelector('.turn-live-status[role=status]') != null && ${modelIs('model-1')}`)
  await click('#finish-second')
  await wait(`document.querySelectorAll('.sb-sess.running').length === 1 && ${modelIs('model-1')}`)
  await send('Queued continuation one')
  await wait(`document.querySelector('textarea').value === ''`)
  if (await read(`${requests}.length !== 3 || ${requests}[2].dispatchMode !== 'queue'`)) {
    throw new Error('Busy session did not queue its continuation on the host')
  }
  if (!await read(`!('run-3' in ${deliveries})`)) {
    throw new Error('Queued continuation was delivered before the run it waited behind finished')
  }
  await click('#finish-first')
  await wait(`'run-3' in ${deliveries}`)
  const actual = await read(requests)
  const queuedDelivery = await read(`${deliveries}['run-3']`)
  if (actual.map((request) => request.model?.id).join(',') !== 'model-1,model-2,model-1' || actual[2].queueBehindRunId !== 'run-1' || actual[2].expectedExternalSessionId != null || queuedDelivery !== 'native-1' || actual[0].effort !== 'high' || actual[1].effort != null || actual[2].effort !== 'high') {
    throw new Error('Wrong per-session request models: ' + JSON.stringify({ actual, deliveries: await read(deliveries) }))
  }
  await click('.sb-new')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && ${modelIs('model-2')}`)
  await click('#remount')
  await wait(modelIs('model-2'))
  await pickSession('Conversation two')
  await wait(modelIs('model-2'))
  await pickSession('Conversation one')
  await wait(modelIs('model-1'))
  await click('#legacy')
  await wait(`document.querySelectorAll('.sb-sess').length === 4`)
  await pickSession('Legacy conversation')
  await wait(`${modelIs('model-1')} && document.querySelector('.model-effort-effort')?.textContent === 'High'`)
  await click('.sb-new')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && ${modelIs('model-2')}`)
  const capabilities = `JSON.parse(document.querySelector('#model-state').textContent).capabilityRequests`
  if (!await read(`${capabilities}.skills.length === 0 && ${capabilities}.mcp.length === 0`)) {
    throw new Error('Skills/MCP inventory loaded before opening its page')
  }
  if (!await read(`document.querySelector('.sb-nav .sb-navmeta') == null && document.querySelector('.sb-nav .sb-navdot') == null`)) {
    throw new Error('Skills/MCP navigation still displays background inventory metadata')
  }
  await click('.sb-new')
  await wait(modelIs('model-2'))
  if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await click('.sb-workbench-toggle')
  }
  await click('.sb-nav [title="Skills"]')
  await wait(`${capabilities}.skills.length === 1 && document.querySelector('.capabilities-modal--skills')?.textContent.includes('fixture Skill unavailable')`)
  if (!await read(`${capabilities}.mcp.length === 0`)) throw new Error('Opening Skills also loaded MCP')
  await click('.capability-kind-tabs [role="tab"]:nth-child(2)')
  await wait(`${capabilities}.mcp.length === 1 && document.querySelector('.capabilities-modal--mcp')?.textContent.includes('fixture MCP unavailable')`)
  await click('[aria-label="刷新 MCP 运行状态"]')
  await wait(`${capabilities}.mcp.length === 2`)
  await click('[aria-label="关闭能力面板"]')

  const selectAgent = async (id) => {
    await click('.clibtn')
    await wait(`document.querySelector('.climenu [data-agent-id="${id}"]') != null`)
    await click(`.climenu [data-agent-id="${id}"]`)
    await wait(`document.querySelector('.clibtn').dataset.agentId === '${id}'`)
  }
  await selectAgent('codex')
  if (!await read(`${capabilities}.skills.length === 1 && ${capabilities}.mcp.length === 2`)) throw new Error('Hidden inventory refreshed on Provider switch')
  await click('.sb-nav [title="Skills"]')
  await wait(`${capabilities}.skills.length === 2`)
  if (!await read(`${capabilities}.skills.at(-1).providerId === 'codex'`)) throw new Error('Skills loaded the previous Provider context')
  await click('[aria-label="关闭能力面板"]')
  await selectAgent('pi:first')
  await click('.sb-nav [title="MCP"]')
  await wait(`${capabilities}.mcp.length === 3`)
  if (!await read(`${capabilities}.mcp.at(-1).agentProfileId === 'pi:first'`)) throw new Error('MCP lost its Pi Profile context')
  await click('[aria-label="关闭能力面板"]')
  await selectAgent('pi:second')
  if (!await read(`${capabilities}.skills.length === 2 && ${capabilities}.mcp.length === 3`)) throw new Error('Hidden inventory refreshed on Pi Profile switch')
  await click('.sb-nav [title="Skills"]')
  await wait(`${capabilities}.skills.length === 3`)
  if (!await read(`${capabilities}.skills.at(-1).agentProfileId === 'pi:second'`)) throw new Error('Skills loaded the previous Pi Profile')
  await click('[aria-label="关闭能力面板"]')
  await click('#remount')
  await wait(`document.querySelector('.clibtn')?.dataset.agentId === 'pi:second'`)
  if (!await read(`${capabilities}.skills.length === 3 && ${capabilities}.mcp.length === 3`)) throw new Error('Remount restarted hidden inventory discovery')
  // Recovery must work inside the production App with an existing, locked session.
  await pickSession('Conversation one')
  await wait(`document.querySelector('.turn-live-status[role=status]') != null && ${modelIs('model-1')}`)
  await click('textarea[aria-label="描述任务"]')
  await wait(`document.activeElement === document.querySelector('textarea[aria-label="描述任务"]')`)
  await contents.insertText('Draft survives detection timeout')
  await wait(`document.querySelector('textarea').value === 'Draft survives detection timeout'`)
  await click('#fail-detection')
  const state = `JSON.parse(document.querySelector('#model-state').textContent)`
  await wait(`document.querySelector('.composer-retry-detection')?.disabled === false && document.querySelector('.send').disabled`)
  if (!await read(`document.querySelector('.clibtn').disabled && document.querySelector('.clibtn').dataset.agentId === 'claude'`)) throw new Error('Existing session runtime was not locked')
  await click('#hold-detection')
  const controlReads = await read(`${state}.controlRequests.length`)
  await click('.composer-retry-detection')
  await wait(`document.querySelector('.composer-retry-detection').disabled && ${state}.controlRequests.length === ${controlReads + 1}`)
  await click('#release-detection')
  await wait(`document.querySelector('.composer-retry-detection')?.disabled === false && document.querySelector('.send').disabled`)
  if (!await read(`document.querySelector('.composer-status').textContent.includes('fixture detection timeout')`)) throw new Error('Failed retry hid the detection error')
  await click('#recover-detection')
  await click('.composer-retry-detection')
  await wait(`document.querySelector('.composer-retry-detection') == null && !document.querySelector('.send').disabled && ${modelIs('model-1')}`)
  if (!await read(`document.querySelector('textarea').value === 'Draft survives detection timeout' && ${requests}.length === 3 && ${state}.controlRequests.at(-1).providerId === 'claude' && ${state}.controlRequests.at(-1).cwd === '/fixture'`)) throw new Error('Retry lost the draft/runtime/context or sent it automatically')
  // Queue the retained draft; the managed conversation can still be archived while running.
  await click('.send')
  await wait(`document.querySelector('textarea').value === ''`)
  await wait(`document.querySelector('[aria-label="存档对话：Conversation one"]')?.disabled === false`)
  if (!await read(`${requests}.length === 4 && ${requests}[3].dispatchMode === 'queue' && ${requests}[3].prompt === 'Draft survives detection timeout' && !${state}.runIds.includes('run-4')`)) {
    throw new Error('Recovered draft did not stay queued behind the managed conversation')
  }
  // Legacy sessions still archive while running; use the dedicated legacy row for that path.
  await pickSession('Legacy archive')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null`)
  await send('Legacy archive run')
  await wait(`${requests}.length === 5 && document.querySelector('.turn-live-status[role=status]') != null`)
  await send('Queued legacy message must not run')
  await wait(`document.querySelector('textarea').value === ''`)
  await click('[aria-label="存档会话：Legacy archive"]')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && !document.querySelector('[aria-label="存档会话：Legacy archive"]') && ${state}.stoppedRuns.includes('run-5')`)
  if (await read(`${requests}.length !== 6 || ${requests}[5].dispatchMode !== 'queue' || ${state}.runIds.includes('run-6')`)) {
    throw new Error('Archiving current legacy session drained its queue')
  }
  await click('.sb-undo button')
  await wait(`document.querySelector('[aria-label="存档会话：Legacy archive"]') != null`)
  await pickSession('Legacy archive')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null`)
  if (await read(`${requests}.length`) !== 6) throw new Error('Undo resumed archived execution')
  await send('Run for background archive')
  await wait(`${requests}.length === 7 && document.querySelector('.turn-live-status[role=status]') != null`)
  await send('Queued background message must not run')
  await wait(`document.querySelector('textarea').value === ''`)
  await pickSession('Conversation two')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null`)
  await click('[aria-label="存档会话：Legacy archive"]')
  await wait(`!document.querySelector('[aria-label="存档会话：Legacy archive"]') && ${state}.stoppedRuns.includes('run-7')`)
  if (!await read(`${requests}.length === 8 && ${requests}[7].dispatchMode === 'queue' && !${state}.runIds.includes('run-8') && document.querySelector('.sb-sess[aria-current="true"]').textContent.includes('Conversation two')`)) throw new Error('Background archive changed selection or sent its queue')
  await click('.sb-undo button')
  await wait(`document.querySelector('[aria-label="存档会话：Legacy archive"]') != null`)
  await pickSession('Legacy archive')
  await wait(`document.querySelector('.turn-live-status[role=status]') == null && document.querySelector('.prompt-queue') == null`)
  if (await read(`${requests}.length`) !== 8) throw new Error('Background archive queue resumed after undo')
  await click('.sb-new')
  await wait(`document.querySelector('.clibtn').disabled === false`)
  await click('#legacy-provisional')
  await wait(`document.querySelector('[aria-label="存档会话：Provisional archive"]') != null`)
  await pickSession('Provisional archive')
  await wait(`${requests}.length === 9 && document.querySelector('.turn-live-status[role=status]') != null`)
  await send('Queued provisional message must not run')
  await wait(`document.querySelector('textarea').value === ''`)
  await click('#hold-archive')
  await click('[aria-label="存档会话：Provisional archive"]')
  await wait(`${state}.stoppedRuns.includes('run-9')`)
  await pickSession('Conversation two')
  await wait(`document.querySelector('.sb-sess[aria-current="true"]')?.textContent.includes('Conversation two')`)
  await click('#release-archive')
  await wait(`document.querySelector('.sb-undo')?.textContent.includes('Provisional archive')`)
  if (!await read(`${requests}.length === 10 && ${requests}[9].dispatchMode === 'queue' && !${state}.runIds.includes('run-10') && document.querySelector('.sb-sess[aria-current="true"]').textContent.includes('Conversation two')`)) throw new Error('Late archive acknowledgment reset the newer selection or drained a provisional queue')
  if (screenshotPath) for (const theme of ['dark', 'light']) {
    await read(`document.documentElement.dataset.theme = '${theme}'; new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    const bounds = await read(`(() => {
      const { x, y, width, height } = document.querySelector('.sb-nav').getBoundingClientRect()
      return { x: Math.round(x), y: Math.round(y), width: Math.ceil(width), height: Math.ceil(height) }
    })()`)
    const image = await contents.capturePage(bounds)
    require('node:fs').writeFileSync(screenshotPath + '-' + theme + '.png', image.toPNG())
  }
  return { retryDetection: { lockedSession: true, failedRetry: true, pendingDisabled: true, draftAndModelPreserved: true, originalContext: true, noAutoSend: true }, archive: { managedArchiveEnabledWhileRunning: true, legacyCurrentRunning: true, legacyBackgroundRunning: true, legacyProvisionalRun: true, selectionRace: true, queuesCancelled: true, undoDoesNotResume: true }, models: actual.map((request) => request.model.id), newDefault: 'model-2', effortIsolated: true, nativeCapture: true, backgroundTerminalCapture: true, queuedContinuation: true, persisted: true, legacyArchiveRestored: true, lazyInventory: { backgroundRequests: 0, skillsRequests: 3, mcpRequests: 3, providerAndProfileContext: true } }
}
