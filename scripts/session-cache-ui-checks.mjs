// Serialized into the isolated Electron runner. All clicks and keyboard input
// go through Chromium's native event path, not HTMLElement.click().
export async function exerciseSessionCache(contents) {
  const read = async expression => {
    // Electron can replace renderer rejections with a generic execution error.
    // Return diagnostics as data, then fail in the driver with the original predicate.
    const result = await contents.executeJavaScript(`(async () => {
      try { return { ok: true, value: await (${expression}) }; }
      catch (error) { return { ok: false, message: String(error?.message ?? error), state: {
        busy: document.querySelector('.chat-transcript')?.getAttribute('aria-busy'),
        source: document.querySelector('.chat-transcript')?.getAttribute('data-history-source'),
        turns: Array.from(document.querySelectorAll('.transcript-turn'), turn => turn.dataset.runId),
        fixture: document.getElementById('cache-state')?.textContent,
        body: document.body.innerText.slice(-1800)
      } }; }
    })()`)
    if (!result.ok) throw new Error(`Cache UI expression failed: ${expression.slice(0, 500)}\n${result.message}\n${JSON.stringify(result.state)}`)
    return result.value
  }
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const wait = expression => read(`(async () => {
    const deadline = Date.now() + 5000;
    while (!(${expression})) {
      if (Date.now() > deadline) throw new Error('Cache UI timeout: ' + ${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 16));
    }
  })().catch(error => { console.error('Cache UI wait rejected:', error.stack); throw error; })`)
  const click = async expression => {
    const point = await read(`(() => {
      const element = ${expression};
      if (!element) throw new Error('Cache native target missing');
      const rect = element.getBoundingClientRect();
      const point = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      if (!element.contains(document.elementFromPoint(point.x, point.y))) throw new Error('Cache native target obscured');
      return point;
    })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
  }
  const select = id => click(`Array.from(document.querySelectorAll('button.sb-sess')).find(element => element.textContent.includes(${JSON.stringify(id)}))`)
  const control = id => click(`document.getElementById(${JSON.stringify(id)})`)
  const pending = id => wait(`JSON.parse(document.getElementById('cache-state').textContent).pending.includes(${JSON.stringify(id)})`)
  const ready = (id, version = 1) => wait(`document.querySelector('.chat-transcript[aria-busy="false"][data-history-source="authoritative"]') && document.querySelector('.chat-transcript').textContent.includes(${JSON.stringify(`Authoritative ${id} v${version}`)})`)
  // Bridge pending/resolution is not a React commit. Wait for the exact DOM
  // state while the fixture still holds authority replies, then assert it again.
  // A warm snapshot is display-only: the target timeline is readable at once and
  // must not claim authority before the main read settles
  // (docs/performance-experiments/20261028-session-under-100ms.md §1-2).
  const cached = async id => {
    const condition = `document.querySelector('.chat-transcript[aria-busy="false"][data-history-source="preview"]') != null &&
      document.querySelector('.chat-transcript')?.textContent.includes(${JSON.stringify(`Authoritative ${id}`)}) &&
      document.querySelector('.loading-status[data-status="loading"]') != null`
    await wait(condition)
    return read(condition)
  }
  const stateOf = () => read(`JSON.parse(document.getElementById('cache-state').textContent)`)
  const noTurns = async () => {
    const condition = `document.querySelectorAll('.transcript-turn').length === 0`
    await wait(condition)
    return read(condition)
  }
  // Selecting a completed session publishes the target shell plus that target's
  // own catalog hint at once (docs/performance-experiments/20261028-session-under-100ms.md
  // §1-2). The preview turn is the only turn, it is labeled non-authoritative and
  // readable, and no other session's history may stay under the new selection.
  const targetPreview = async id => {
    const condition = `document.querySelector('.sb-sess[aria-current="true"]')?.textContent.includes(${JSON.stringify(id)}) &&
      document.querySelector('.chat-transcript[aria-busy="false"]') != null &&
      document.querySelector('.chat-transcript')?.getAttribute('data-history-source') === 'preview' &&
      document.querySelectorAll('.transcript-turn').length === 1 &&
      document.querySelector('.transcript-turn')?.dataset.runId === ${JSON.stringify(`session-preview:${id}`)} &&
      document.querySelector('.chat-transcript').textContent.includes(${JSON.stringify(id)}) &&
      !document.querySelector('.chat-transcript').textContent.includes('Authoritative') &&
      document.querySelector('.loading-status[data-status="loading"]') != null &&
      document.querySelector('button.send').disabled && !document.querySelector('button[title="从此轮创建分支会话"]')`
    await wait(condition)
    return read(condition)
  }
  await wait(`document.querySelectorAll('button.sb-sess').length === 2`)

  await select('cache-a'); await pending('cache-a')
  check(await targetPreview('cache-a'), 'Cold selection did not publish its own catalog preview')
  check(await read(`document.querySelector('button.send').disabled && !document.querySelector('button[title="从此轮创建分支会话"]')`), 'Catalog preview enabled send or fork before authoritative history')
  await control('resolve-a'); await ready('cache-a')
  await select('cache-b'); await pending('cache-b')
  check(await targetPreview('cache-b'), 'Cold B kept another session history under the new selection')
  await control('resolve-b'); await ready('cache-b')

  await control('emit-degraded-health')
  await wait(`JSON.parse(document.getElementById('cache-state').textContent).healthEvents === 1`)
  check((await stateOf()).recoveryReads === 0, 'Idle degraded health recovered an unrelated run')
  const beforeCache = await stateOf()
  await control('arm-buffer-on-selection')
  await select('cache-a'); await pending('cache-a')
  check(await cached('cache-a'), 'Warm page was not rendered before authority response')
  check((await stateOf()).traceRecoveries === beforeCache.traceRecoveries, 'Display-only cache acknowledged authoritative trace recovery')
  await wait(`JSON.parse(document.getElementById('cache-state').textContent).traceAcknowledgements === ${beforeCache.traceAcknowledgements + 1}`)
  check(await read(`!document.querySelector('.chat-transcript').textContent.includes('BUFFERED BEFORE SELECTION')`), 'Buffered previous-run trace survived cache installation')
  await control('emit-old-trace'); await control('emit-degraded-health')
  await wait(`JSON.parse(document.getElementById('cache-state').textContent).traceAcknowledgements === ${beforeCache.traceAcknowledgements + 2}`)
  const pendingCache = await stateOf()
  check(pendingCache.traceAcknowledgements === beforeCache.traceAcknowledgements + 2, 'Ignored stale batch was not consumed')
  check(pendingCache.traceRecoveries === beforeCache.traceRecoveries && pendingCache.recoveryReads === beforeCache.recoveryReads, 'Cache recovered an old focused run before authority')
  check(await read(`!document.querySelector('.chat-transcript').textContent.includes('STALE OTHER SESSION')`), 'Late previous-focused traces entered cached history')
  check(await read(`document.querySelector('button.send').disabled && !document.querySelector('button[title="从此轮创建分支会话"]')`), 'Cache enabled send or fork before refresh')
  await click(`document.querySelector('textarea')`)
  await wait(`document.activeElement === document.querySelector('textarea')`)
  await contents.insertText('draft while refreshing')
  await wait(`document.querySelector('textarea').value === 'draft while refreshing'`)
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  contents.sendInputEvent({ type: 'char', keyCode: '\r' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  check(await read(`JSON.parse(document.getElementById('cache-state').textContent).starts === 0`), 'Enter launched a provider while cache was pending')
  await control('update-a'); await control('resolve-a'); await ready('cache-a', 2)
  check((await stateOf()).traceRecoveries === beforeCache.traceRecoveries + 1, 'Changed authority page did not acknowledge recovery once')
  const refreshed = await read(`({ source: document.querySelector('.chat-transcript')?.getAttribute('data-history-source'),
    fork: document.querySelector('button[title="从此轮创建分支会话"]') != null,
    disabled: document.querySelector('button.send').disabled, input: document.querySelector('textarea').value,
    composer: document.querySelector('.composer')?.textContent })`)
  check(refreshed.source === 'authoritative' && refreshed.fork && !refreshed.disabled,
    'Authority refresh did not replace cached state or restore controls: ' + JSON.stringify(refreshed))

  await select('cache-b'); await pending('cache-b')
  check(await cached('cache-b'), 'Warm B snapshot missing')
  await select('cache-a'); await pending('cache-a')
  await control('resolve-b')
  check(await cached('cache-a'), 'A superseded B response replaced current A cache')
  const beforeConfirmation = await stateOf()
  await control('emit-old-trace')
  await control('resolve-a'); await ready('cache-a', 2)
  check((await stateOf()).traceRecoveries === beforeConfirmation.traceRecoveries + 1, 'Exact authority confirmation did not acknowledge recovery once')
  check(await read(`!document.querySelector('.chat-transcript').textContent.includes('STALE OTHER SESSION')`), 'Exact confirmation retained contaminated cached history')
  check(await read(`document.querySelector('textarea').value === 'draft while refreshing'`), 'Warm selection lost its scoped draft')

  await select('cache-b'); await pending('cache-b')
  await control('resolve-b'); await ready('cache-b')
  await select('cache-a'); await pending('cache-a')
  check(await cached('cache-a'), 'Failure control requires a real cache hit')
  await control('reject-a')
  await wait(`document.querySelector('.chat-state-slot > .empty-state[data-status="error"]') != null`)
  check(await noTurns(), 'Failed authority response kept cached history as current evidence')
  check(await read(`document.querySelector('.chat-state-slot > .empty-state[data-status="error"][role="alert"]')?.textContent.includes('没能读取会话历史') && !document.querySelector('.chat-body').textContent.includes('fixture source unavailable')`), 'Authority read failure was hidden or leaked the raw error')
  await select('cache-a'); await pending('cache-a')
  check(await read(`!document.querySelector('.chat-transcript').textContent.includes('Authoritative cache-a') &&
    Array.from(document.querySelectorAll('.transcript-turn')).every(turn => (turn.dataset.runId ?? '').startsWith('session-preview:cache-a'))`), 'Rejected cache resurrected on retry')
  await control('resolve-a'); await ready('cache-a', 2)

  await select('cache-b'); await pending('cache-b')
  check(await cached('cache-b'), 'Invalidation control requires a real B cache hit')
  await control('invalidate-cache')
  // Native input dispatch does not await React's commit. Observe the existing
  // uncached-loading state and require the visible cache to clear while the
  // authority request is still pending; keep the no-turns and stale-response checks.
  await wait(`document.querySelector('.chat-transcript[aria-busy="true"] .skeleton-rows[role="status"]')`)
  await wait(`document.querySelectorAll('.transcript-turn').length === 0`)
  check(await noTurns(), 'Deletion invalidation left a pending cached page visible')
  await control('resolve-b'); await ready('cache-b')
  await select('cache-a'); await pending('cache-a')
  check(await targetPreview('cache-a'), 'Invalidated A cache did not publish the A catalog preview')
  await control('resolve-a'); await ready('cache-a', 2)
  await select('cache-b'); await pending('cache-b')
  // The old pending B response may still be displayed when it arrives (its
  // selection is current), but `SessionHistorySnapshotCache.put` drops it when the
  // captured revision no longer matches (session-history-cache.ts:47, cleared at
  // :88-89 via app-state.ts:141). B is therefore cold here, not a resurrected cache.
  check(await targetPreview('cache-b'), 'An old pending read reinserted B history after invalidation')
  await control('resolve-b'); await ready('cache-b')
  await select('cache-a'); await pending('cache-a')
  check(await cached('cache-a'), 'Focus supersession requires a real warm cache')
  await control('focus-live-b'); await pending('cache-b')
  check(await read(`document.querySelector('.chat-transcript')?.getAttribute('data-history-source') === 'authoritative'`), 'Authoritative live focus retained the preview source marker')
  await control('resolve-a')
  await wait(`!JSON.parse(document.getElementById('cache-state').textContent).pending.includes('cache-a')`)
  check(await read(`document.querySelector('.chat-transcript[aria-busy="true"]') != null && !document.querySelector('.chat-transcript').textContent.includes('Authoritative cache-a')`), 'Late cache authority replaced the newer live focus')
  await control('resolve-b')
  await wait(`document.querySelector('.chat-transcript[aria-busy="false"]') && document.querySelector('.chat-transcript').textContent.includes('AUTHORITATIVE LIVE B')`)
  check(await read(`document.querySelector('.transcript-turn[data-run-id="live-b"]') != null`), 'Focused live run was lost during its own history restoration')
  // The 2026-10-28 contract switches immediately to the selected catalog preview.
  // Keep A's request alive, but never let its late response replace selected B.
  await control('invalidate-cache')
  await select('cache-a'); await pending('cache-a')
  await control('resolve-a'); await ready('cache-a', 2)
  await click('document.querySelector(".sb-new")')
  await wait('!document.querySelector(".sb-sess[aria-current=true]")')
  await select('cache-a'); await pending('cache-a')
  check(await cached('cache-a'), 'Retained refresh control needs a warm A snapshot')
  await select('cache-b')
  // A click publishes B and starts B's own read (app-session-actions.ts:203-223 shell,
  // :226-228/:266-268 read) while A's request is neither cancelled nor re-issued: :207
  // isCurrent only decides whose response may publish, and :199 drops a repeat click on
  // the already-selected session. The single-pending-A expectation described the retired
  // "keep A selected until its history is ready" contract.
  const bothPending = `(() => { const pending = JSON.parse(document.getElementById('cache-state').textContent).pending
    return pending.length === 2 && new Set(pending).size === 2 && pending.includes('cache-a') && pending.includes('cache-b') })()`
  await wait(bothPending)
  check(await read(bothPending), 'Cold B superseded A authority before A could finish')
  check(await targetPreview('cache-b'), 'Cold B did not publish its own catalog preview while both reads were pending')
  await control('resolve-a')
  await wait(`JSON.stringify(JSON.parse(document.getElementById('cache-state').textContent).pending)==='["cache-b"]'`)
  // A's late authority is dropped by the selection sequence (app-session-actions.ts:207
  // isCurrent) while B still shows only its own catalog preview: the newer selection
  // keeps its shell and A's page is never published under it.
  check(await targetPreview('cache-b'), 'Superseded A response replaced the newer B page')
  await control('reject-b')
  await wait(`document.querySelector('.chat-state-slot > .empty-state[data-status="error"]')?.textContent.includes('没能读取会话历史')`)
  check(await read(`!document.querySelector('.chat-body').textContent.includes('fixture target unavailable')`), 'Session read leaked a raw error into the UI')
  check(await noTurns(), 'Failed B stranded a cached or loading page as current evidence')
  check(await read(`document.querySelector('.sb-sess[aria-current="true"]')?.textContent.includes('cache-b') &&
    !document.querySelector('.chat-transcript').textContent.includes('Authoritative cache-a')`), 'Failed B resurrected the previous session history')
  check(await read(`document.querySelector('.chat-transcript[aria-busy="false"]') != null && !document.querySelector('.chat-transcript .loading-status[data-status="loading"], .chat-transcript .skeleton-rows')`), 'Failed B kept a loading or cache-only timeline')
  // An empty draft disables send by itself (ComposerControls.tsx:125), so restore a real
  // draft through native input before requiring the execution control back. Nothing is
  // sent: the final starts/forks guard must stay 0.
  await contents.focus()
  await click(`document.querySelector('textarea')`)
  await wait(`document.activeElement === document.querySelector('textarea')`)
  await contents.insertText('draft after failed target')
  await wait(`document.querySelector('textarea').value === 'draft after failed target'`)
  check(await read('!document.querySelector("button.send").disabled'), 'Failed B left the composer locked in a loading or cache-only state')
  check(await read(`JSON.parse(document.getElementById('cache-state').textContent).starts === 0 && JSON.parse(document.getElementById('cache-state').textContent).forks === 0`), 'Failed B probe launched or forked a provider')
  // The probe draft belongs to B; clear it so later selections keep their own drafts.
  await contents.selectAll()
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await wait(`document.querySelector('textarea').value === ''`)
  await select('cache-b'); await pending('cache-b')
  if (await read(`document.querySelector('.sb-workbench-toggle')?.getAttribute('aria-expanded') === 'false'`)) {
    await click('document.querySelector(".sb-workbench-toggle")')
    await wait(`document.querySelector('.sb-workbench-drawer-inner')?.inert === false && document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length === 0 && (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) >= 24`)
  }
  await click('document.querySelector(".sb-navitem:not([title])")')
  await wait('document.querySelector(".analytics-page") != null')
  await control('resolve-b')
  await wait('JSON.parse(document.getElementById("cache-state").textContent).pending.length===0')
  check(await read('!!document.querySelector(".analytics-page") && !document.querySelector(".chat-transcript")'), 'Late B history pulled navigation back from Analytics')
  await select('cache-b'); await pending('cache-b')
  await control('resolve-b'); await ready('cache-b')
  const state = await read(`JSON.parse(document.getElementById('cache-state').textContent)`)
  check(state.starts === 0 && state.forks === 0 && state.pending.length === 0, 'Fixture left work or invoked a provider: ' + JSON.stringify(state))
  return { cachedBeforeAuthority: true, catalogPreviewOnSelection: true, failedTargetRemainsSelected: true, supersededResponseDropped: true, lateHistoryCannotNavigate: true, controlsRemainLocked: true, refreshedAuthority: true,
    supersededResponseIgnored: true, failureHonest: true, retryNoResurrection: true,
    deletionAndPendingReadFenced: true, draftPreserved: true, nativeInput: true,
    staleTraceIsolation: true, bufferedTraceCleared: true, cacheCannotAcknowledgeRecovery: true,
    exactAuthorityConfirmation: true, liveFocusSupersedesCache: true, ...state }
}
