import { CHILD_COMPOSER, CHILD_PANEL, json, sideChatDriver } from './side-chat-driving.mjs'

/**
 * A user-driven Provider switch of the parent, with the child still open and running.
 *
 * The parent is only ever adopted by an explicit user action (choosing another Agent in the
 * parent composer), never by a side chat. The child's own frozen source, its tabs and its
 * run must survive, the child must stay reachable from the new conversation scope, and the
 * window may hold at most one child body and one child subscription next to the main one.
 */
export async function exerciseSideChatAdoption({ cdp, evaluate, check, ipcCountsPath, inputsPath, callsPath,
  workspace, rendererFailures = [] }) {
  const { capture, click, clickAt, counts, createChild, idle, inputs, wait, conversation, selectProvider, stopRun,
    awaitFixtureRun } = sideChatDriver({ cdp, evaluate, check, ipcCountsPath, inputsPath, callsPath,
    rendererFailures, label: 'Side-chat adoption' })
  // `wait` is an in-page synchronous expression; an IPC promise is always truthy there.
  const poll = async (expression, label, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`${label} did not settle: ${json(await evaluate(expression))}`)
  }
  // Adoption only exists for a legacy native parent: a managed conversation is already
  // the logical owner. Reuse the shipped entry the other smokes use to produce a real
  // native run, then open that row from the sidebar like a user would.
  const legacyPrompt = 'side chat legacy adoption parent'
  const legacyContext = { providerId: 'codex', cwd: workspace }
  await evaluate(`window.scry.newSession(${json(legacyContext)})`)
  const legacyStart = await evaluate(`window.scry.start(${json({ ...legacyContext,
    expectedExternalSessionId: null, prompt: legacyPrompt })})`)
  await awaitFixtureRun(legacyPrompt)
  const legacyRun = inputs().filter(entry => entry.prompt === legacyPrompt).at(-1)
  check(legacyRun?.runId === legacyStart.runId && typeof legacyRun.sessionId === 'string',
    `the legacy parent never reached the fixture: ${json({ legacyStart, legacyRun })}`)
  await poll(`window.scry.activeRuns().then(runs => !runs.some(run => run.runId === ${json(legacyStart.runId)}))`,
    'the legacy parent run')
  // The sidebar row appears once the real run lifecycle has published its catalog entry.
  await poll(`window.scry.listProjects().then(projects => projects.some(project =>
    project.cwd === ${json(workspace)} && project.sessions.some(session =>
      session.externalSessionId === ${json(legacyRun.sessionId)})))`, 'the legacy parent catalog row')
  // The catalog read above is only an IPC answer; the sidebar button is a render of the
  // App's own projects state and can land after the catalog does. Count and click only a
  // row that is really on screen.
  const legacyParentRows = `[...document.querySelectorAll('.sb-sess')].filter(row =>
    row.dataset.provider === 'codex' && row.dataset.conversationId == null &&
    row.textContent.includes(${json(legacyPrompt)}))`
  const parentRows = () => evaluate(`[...document.querySelectorAll('.sb-sess')].map(row => ({
    id: row.dataset.conversationId ?? null, provider: row.dataset.provider ?? null,
    text: row.textContent.slice(0, 40) }))`)
  await wait(`${legacyParentRows}.length > 0`, 30000).catch(async () => {
    throw new Error(`the legacy parent sidebar row never rendered: ${json(await parentRows())}`)
  })
  const nativeParentRows = await evaluate(`${legacyParentRows}.length`)
  check(nativeParentRows === 1,
    `the legacy parent must be exactly one sidebar row: ${json({ nativeParentRows, parentRows: await parentRows() })}`)
  await clickAt(`${legacyParentRows}[0]`)
  await wait(`${legacyParentRows}.some(row => row.classList.contains('active'))`)
  // A side chat needs a rendered terminal turn; the row opening is not the transcript.
  // Same shipped signal the execution pass uses: a settled fixture turn with its tool row.
  await wait(`document.querySelector('#main-pane .tool-group-row') != null && document.querySelector('#main-pane .stop') == null`)
  await idle()
  const runChildId = await createChild()
  await idle()
  const child = await conversation(runChildId)
  const source = child.sideChat?.source
  check(source?.kind === 'native-session' && source.providerId === 'codex' &&
    source.cwd === workspace && source.nativeSessionId === legacyRun.sessionId,
    `the child has no legacy native frozen source to adopt: ${json({ source, legacyRun, workspace })}`)
  const parentNativeSession = source.nativeSessionId

  // A child run under another Provider: the parent's own Provider must stay idle, otherwise
  // the host would (correctly) refuse to adopt a session that is still executing.
  await selectProvider('claude')
  await wait(`document.querySelector('${CHILD_PANEL} .runtime-composer .clibtn')?.dataset.agentId === 'claude'`)
  await click(CHILD_COMPOSER)
  await cdp.send('Input.insertText', { text: 'side chat hold adoption' })
  await wait(`document.querySelector('${CHILD_COMPOSER}')?.value.includes('adoption') === true`)
  await click(`${CHILD_PANEL} .send`)
  await awaitFixtureRun('side chat hold adoption')
  await wait(`document.querySelector('${CHILD_PANEL} .turn-live-status[role="status"]') != null`, 20000)
  const childTurnsBefore = (await conversation(runChildId)).turns.length
  const before = await evaluate(`(() => {
    const pane = document.querySelector('#right-surface-pane')
    return { tabs: [...pane.querySelectorAll('[data-side-chat-tab-id]')].map(node => node.dataset.sideChatTabId),
      active: [...pane.querySelectorAll('[data-side-chat-tab-id]')]
        .find(node => node.querySelector('[role="tab"][aria-selected="true"]'))?.dataset.sideChatTabId ?? null,
      surface: document.querySelector('${CHILD_PANEL} .side-chat-surface')?.dataset.sideChatId ?? null,
      bodies: document.querySelectorAll('[data-side-chat-id]').length,
      composers: document.querySelectorAll('${CHILD_PANEL} .runtime-composer').length }
  })()`)
  const runBefore = (await conversation(runChildId)).summary.activeRunId ?? null
  check(runBefore != null, `the child run never became active before the switch: ${json(before)}`)

  // The explicit user action: choose another Agent in the parent composer. Adoption and the
  // move of the workbench scope are the App's own behaviour, not something this test calls.
  const switchCounts = counts()
  await selectProvider('claude', '#main-pane')
  const adopted = await evaluate(`(async () => {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const row = document.querySelector('.sb-sess.active')
      const conversationId = row?.dataset.conversationId ?? null
      if (conversationId) {
        const page = await window.scry.conversations.read(conversationId).then(page => ({ id: page.summary.id,
          cwd: page.summary.cwd, turnCount: page.summary.turnCount,
          bindings: page.bindings.map(binding => ({ providerId: binding.providerId,
            nativeSessionId: binding.nativeSessionId ?? null })) }), () => null)
        if (page) return { conversationId, page }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return { conversationId: null, page: null }
  })()`)
  check(adopted.page != null, `the parent was never adopted into a conversation: ${json(adopted)}`)
  const binding = adopted.page.bindings.find(candidate => candidate.nativeSessionId === parentNativeSession)
  check(binding?.providerId === source.providerId,
    `the adopted conversation must bind the parent's own native session: ${json({ adopted, parentNativeSession, source })}`)
  await idle()
  const after = await evaluate(`(() => {
    const pane = document.querySelector('#right-surface-pane')
    return { tabs: [...pane.querySelectorAll('[data-side-chat-tab-id]')].map(node => node.dataset.sideChatTabId),
      active: [...pane.querySelectorAll('[data-side-chat-tab-id]')]
        .find(node => node.querySelector('[role="tab"][aria-selected="true"]'))?.dataset.sideChatTabId ?? null,
      surface: document.querySelector('${CHILD_PANEL} .side-chat-surface')?.dataset.sideChatId ?? null,
      running: document.querySelector('${CHILD_PANEL} .turn-live-status[role="status"]') != null,
      bodies: document.querySelectorAll('[data-side-chat-id]').length,
      composers: document.querySelectorAll('${CHILD_PANEL} .runtime-composer').length,
      provider: document.querySelector('#main-pane .runtime-composer .clibtn')?.dataset.agentId ?? null,
      mainView: document.querySelector('.sb-sess.active')?.dataset.conversationId ?? null }
  })()`)
  const delta = (() => {
    const now = counts()
    return Object.fromEntries(Object.entries(now).filter(([channel, value]) => value - (switchCounts[channel] ?? 0) > 0)
      .map(([channel, value]) => [channel, value - (switchCounts[channel] ?? 0)]))
  })()
  const childAfter = await conversation(runChildId)
  await capture('adoption-switched')
  check(after.provider === 'claude', `the parent did not switch its Agent: ${json(after)}`)
  check(after.mainView === adopted.conversationId,
    `the parent did not become the conversation it was adopted into: ${json({ after, adopted: adopted.conversationId })}`)
  check(after.active === runChildId, `the active child tab must survive the switch: ${json({ before, after, runChildId })}`)
  check(json(after.tabs) === json(before.tabs) && after.active === before.active,
    `the switch changed the child tabs or the active tab: ${json({ before, after })}`)
  check(after.surface === runChildId && after.running,
    `the running child must stay visible across the switch: ${json({ before, after })}`)
  check(after.bodies === 1 && after.composers === 1 && before.bodies === 1,
    `the switch mounted a duplicate child body: ${json({ before, after })}`)
  check((delta['runTraces:subscribe'] ?? 0) <= 2 && (delta['runTraces:unsubscribe'] ?? 0) <= 2,
    `the switch must keep at most the main and one child subscription: ${json(delta)}`)
  check(childAfter.summary.id === runChildId && json(childAfter.sideChat?.source) === json(source) &&
    childAfter.turns.length === childTurnsBefore,
    `the switch rewrote the child's own record or sent into it: ${json({ runChildId, before: childTurnsBefore,
      after: childAfter.turns.length, source: childAfter.sideChat?.source })}`)
  check(childAfter.summary.activeRunId === runBefore,
    `the switch replaced the child's run: ${json({ runBefore, after: childAfter.summary.activeRunId ?? null })}`)
  check(inputs().filter((entry) => entry.prompt === 'side chat hold adoption').length === 1,
    `the switch dispatched the child prompt again: ${json(inputs().map((entry) => entry.prompt).slice(-3))}`)

  // The same child must be reachable from the conversation the user switched to: the scope
  // the workbench now asks for is the conversation, and the host must answer with the child
  // frozen from the native session that conversation now binds.
  const listed = await evaluate(`window.scry.conversations.listSideChats({ source: { kind: 'conversation',
    conversationId: ${json(adopted.conversationId)} }, ids: [${json(runChildId)}] })
    .then(list => ({ total: list.total, ids: list.items.map(item => item.id) }), error => ({ error: String(error) }))`)
  check(listed.ids?.includes(runChildId) === true,
    `the adopted scope does not own the child frozen before it: ${json({ listed, adopted: adopted.conversationId,
      parentNativeSession }) }`)
  // …and the shipped history action in that scope lists the same child, by a real click.
  await click(`#right-surface-pane [data-session-surface-current="true"] button[aria-label="添加 Surface"]`)
  await wait(`document.querySelector('.surface-menu') != null`, 5000)
  await clickAt(`[...document.querySelectorAll('.surface-menu [role="menuitem"]')]
    .find(node => node.textContent.trim() === '历史侧边会话')`)
  await wait(`document.querySelectorAll('[data-side-chat-history-id]').length > 0`, 20000).catch(async () => {
    throw new Error(`the adopted scope listed no side chat: ${json({ listed, rows: await evaluate(
      `document.querySelector('.side-chat-history-modal')?.textContent?.slice(0, 120) ?? null`) })}`)
  })
  const dialogIds = await evaluate(`[...document.querySelectorAll('[data-side-chat-history-id]')]
    .map(node => node.dataset.sideChatHistoryId)`)
  check(dialogIds.includes(runChildId),
    `the adopted scope's history does not list the child: ${json({ dialogIds, runChildId })}`)
  await capture('adoption-history')
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await wait(`document.querySelector('.side-chat-history-modal') == null`, 5000)
  await idle()
  const stopped = await stopRun(CHILD_PANEL)
  await idle()
  return { parentConversationId: adopted.conversationId, binding, parentNativeSession, childId: runChildId,
    tabs: after.tabs, active: after.active, runId: runBefore, childTurns: childAfter.turns.length,
    bodies: after.bodies, subscriptions: delta, listed: { total: listed.total },
    historyRows: dialogIds.length, stopAttempts: stopped, mainView: after.mainView }
}
