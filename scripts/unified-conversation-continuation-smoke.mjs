import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { conversationFixtureArchivePath } from './conversation-ownership-smoke.mjs'
import { exerciseConversationFork } from './conversation-fork-smoke.mjs'
import { exerciseConversationManagement } from './conversation-management-smoke.mjs'
import { exercisePiAgentSwitch, exerciseConversationImages } from './conversation-agent-switch-smoke.mjs'
import { exerciseConversationDeletion } from './conversation-deletion-smoke.mjs'

const json = JSON.stringify

export async function exerciseUnifiedConversationContinuation(state) {
  const { cdp, evaluate, fixture, click, button, key, wait, read, preview, settled, sendRequest, inputs, ledger, capture, captureNarrow, screenshots, id, bPreview, aPreview, final } = state
  const receipts = inputs(fixture)
  assert.equal(receipts.length, 3)
  assert.equal(receipts[0].resume, null)
  assert.equal(receipts[1].resume, null)
  assert.equal(receipts[2].resume, receipts[0].sessionId, 'A→B→A must reuse the original A native context')
  for (const receipt of receipts) {
    if (receipt.historicalContext) {
      assert.equal(createHash('sha256').update(receipt.historicalContext.text).digest('hex'), receipt.historicalContext.contentHash)
      assert.ok(receipt.outgoingPrompt.endsWith(`[Current user request]\n${receipt.prompt}`))
      assert.ok(!receipt.historicalContext.text.includes('smoke fixture result Authorization'), 'tool execution must not be replayed as history')
    } else assert.equal(receipt.outgoingPrompt, receipt.prompt)
  }
  const stored = ledger(fixture, id)
  assert.deepEqual(stored.turns[1].importedItems, bPreview.missingItems.map(item => item.ref))
  assert.deepEqual(stored.turns[2].importedItems, aPreview.missingItems.map((item) => item.ref))
  const omitted = await preview(evaluate, id, 'codex')
  assert.equal(omitted.missingItems.length, 2)
  assert.ok(omitted.missingItems.every(item => item.ref.runId === final.turns[2].runId), 'confirmed history is never resent')
  const duplicate = { ...sendRequest(aPreview, stored.turns[2].commandId, 'desktop remote write three'), permissionMode: 'default' }
  assert.deepEqual(await evaluate(`window.scry.conversations.send(${json(duplicate)})`), { status: 'accepted', runId: final.turns[2].runId, disposition: 'duplicate' })
  const stale = { ...duplicate, commandId: 'stale-ui-preview', expectedRevision: 0 }
  // A stale preview is refused before dispatch, so the host answers with the typed
  // not_sent result instead of an exception the renderer would have to guess about.
  const refused = await evaluate(`window.scry.conversations.send(${json(stale)})`)
  assert.equal(refused.status, 'not_sent')
  assert.match(refused.reason, /对话已变化，请重新预览/)
  assert.equal(inputs(fixture).length, 3)
  const catalog = await evaluate('window.scry.listProjects()')
  const project = catalog.find((project) => project.cwd === fixture.workspace)
  assert.equal(project.conversations.filter((conversation) => conversation.id === id).length, 1)
  assert.ok(project.sessions.every((session) => !receipts.some((receipt) => receipt.providerId === session.providerId && receipt.sessionId === session.externalSessionId)))
  await wait(() => evaluate(`document.querySelectorAll('.sidebar [data-conversation-id=${json(id)}]').length === 1`), 'one stable sidebar entry')
  for (const turn of final.turns) {
    assert.equal(turn.delivery.status, 'accepted')
    assert.equal(turn.history?.done, true)
    assert.ok(turn.history.items.some((item) => item.kind === 'model' && item.text === 'isolated remote assistant evidence'))
  }

  const nativeFork = await exerciseConversationFork({ cdp, evaluate, fixture, click, button, wait, read, preview, settled, sendRequest, inputs, ledger, capture })
  await click(`.sidebar [data-conversation-id=${json(id)}]`)
  await wait(() => evaluate(`document.querySelector('.unified-conversation')?.dataset.conversationId===${json(id)}`), 'return from native fork fixture')
  await wait(() => evaluate('document.querySelector(\'.unified-conversation textarea[aria-label="描述任务"]\') != null'), 'returned conversation finished loading')

  const management = await exerciseConversationManagement({ cdp, evaluate, fixture, id, click, button, key, wait, read, inputs, ledger, capture, captureNarrow })

  const deletion = await exerciseConversationDeletion({ cdp, evaluate, fixture, click, button, key, wait, read, preview, settled, sendRequest, inputs, ledger, capture, captureNarrow })

  const piSwitch = await exercisePiAgentSwitch({ cdp, evaluate, fixture, click, wait, inputs, read, settled, ledger })
  const images = await exerciseConversationImages({ cdp, evaluate, fixture, click, wait, inputs, read, preview, settled, sendRequest, capture })

  // Exercise the actual registered legacy/adoption/Steer handlers while a
  // managed Provider is waiting for an answer, not just a store/controller mock.
  const liveConversation = await evaluate(`window.scry.conversations.create(${json(fixture.workspace)})`)
  const livePreview = await preview(evaluate, liveConversation.id, 'codex')
  const liveRequest = sendRequest(livePreview, 'live-guard-command', 'dock badge question smoke')
  const liveStart = await evaluate(`window.scry.conversations.send(${json(liveRequest)})`)
  const live = await wait(() => evaluate(`window.scry.activeRuns().then(runs=>runs.find(run=>run.runId===${json(liveStart.runId)} && run.pendingQuestions?.length))`), 'live managed question')
  const callsBefore = inputs(fixture)
  // 旧入口不能写统一对话正在使用的那条原生 session。同 cwd 的全新旧会话可以并行，
  // 所以这里拦的是目标 session，不是整个工作区。
  const legacyWrite = await evaluate(`window.scry.deleteSession({providerId:'codex',cwd:${json(fixture.workspace)},externalSessionId:${json(live.externalSessionId)}}).then(()=>null,error=>String(error))`)
  // 这一轮的原生身份可能还没写入 binding：此时 store 的保守所有权围栏先拦，
  // 身份已确认时由 catalog 的会话级围栏拦。两种都是“不能从旧入口写”。
  assert.match(legacyWrite ?? '', /统一对话仍在执行或保存证据|存在未确认投递|已归属统一对话/)
  const adoption = await evaluate(`window.scry.adoptActiveRun(${json(liveStart.runId)}).then(()=>null,error=>String(error))`)
  assert.match(adoption ?? '', /统一对话不能由旧会话入口接管/)
  const steer = (expectedExternalSessionId, messageId, prompt) => evaluate(`window.scry.steer(${json({
    runId: liveStart.runId, providerId: 'codex', cwd: fixture.workspace, expectedExternalSessionId, messageId, prompt, attachments: []
  })})`)
  const staleSteer = await steer('different-session', 'blocked-managed-steer', 'must not send')
  assert.equal(staleSteer.status, 'rejected')
  assert.match(staleSteer.message, /会话身份已变化/)
  assert.deepEqual(inputs(fixture), callsBefore, 'legacy and Steer refusals must not enter an available Provider handler')
  const accepted = await steer(live.externalSessionId, 'managed-steer', 'current session only')
  assert.equal(accepted.status, 'accepted')
  assert.deepEqual(inputs(fixture).slice(callsBefore.length), [
    { operation: 'steer', providerId: 'codex', runId: liveStart.runId, prompt: 'current session only' }
  ])

  // 同一 cwd 并行：第二个统一对话的 run 与 A 同时存活、各自登记原生身份，
  // 并且停掉兄弟 run 不会中断 A 的待答问题。
  const liveBefore = await read(evaluate, liveConversation.id)
  const sibling = await evaluate(`window.scry.conversations.create(${json(fixture.workspace)})`)
  const siblingView = await preview(evaluate, sibling.id, 'codex')
  const siblingStart = await evaluate(`window.scry.conversations.send(${json(sendRequest(siblingView, 'sibling-parallel-command', 'dock badge question smoke'))})`)
  const parallelRuns = await wait(() => evaluate(`window.scry.activeRuns().then(runs => {
    const wanted = runs.filter(run => run.runId === ${json(liveStart.runId)} || run.runId === ${json(siblingStart.runId)})
    return wanted.length === 2 && wanted.every(run => run.pendingQuestions?.length) ? wanted.map(run => [run.runId, run.externalSessionId]) : false
  })`), 'two managed runs pending in one workspace')
  assert.deepEqual(parallelRuns.map(([runId]) => runId).sort(), [liveStart.runId, siblingStart.runId].sort())
  assert.notEqual(parallelRuns[0][1], parallelRuns[1][1], 'parallel managed runs must own distinct native sessions')
  const siblingReceipt = inputs(fixture).at(-1)
  assert.equal(siblingReceipt.cwd, fixture.workspace)
  assert.notEqual(siblingReceipt.sessionId, live.externalSessionId)
  assert.equal((await read(evaluate, liveConversation.id)).summary.revision, liveBefore.summary.revision,
    'starting a sibling conversation must not mutate the live conversation')
  assert.equal(await evaluate(`window.scry.stop(${json(siblingStart.runId)})`), true)
  await wait(() => evaluate(`window.scry.activeRuns().then(runs => !runs.some(run => run.runId === ${json(siblingStart.runId)}))`), 'sibling stop settles')
  const survivor = await evaluate(`window.scry.activeRuns().then(runs => runs.find(run => run.runId === ${json(liveStart.runId)}))`)
  assert.ok(survivor?.pendingQuestions?.length, 'stopping the sibling must not interrupt the other managed run')
  assert.equal(survivor.done, false)
  assert.equal(survivor.externalSessionId, live.externalSessionId, 'the sibling stop must not touch the other native session')
  const liveEntry = `.sidebar [data-conversation-id=${json(liveConversation.id)}]`
  await wait(() => evaluate(`Boolean(document.querySelector(${json(liveEntry)}))`), 'live logical entry')
  await click(liveEntry)
  await wait(() => evaluate("Boolean(document.querySelector('.conversation-chat .turn-live-status[role=status]'))"), 'pending question belongs to a live conversation')
  await wait(() => evaluate("Boolean(document.querySelector('.unified-conversation .question-inline-form'))"), 'the active conversation displays its pending question')
  for (let step = 1; step <= 2; step++) {
    const question = await wait(() => evaluate(`window.scry.activeRuns().then(runs=>runs.find(run=>run.runId===${json(liveStart.runId)})?.pendingQuestions?.find(question=>question.questionId===${json(`${liveStart.runId}:question:`)}+${step}))`), 'next live question')
    const choice = `.unified-conversation .question-option:not(.question-other):has(input[name=${json(`question-${question.questionId}-0`)}])`
    await wait(() => evaluate(`Boolean(document.querySelector(${json(choice)}))`), 'question rendered in unified timeline')
    await click(choice)
    await click('.unified-conversation .question-submit')
    await wait(() => evaluate(`window.scry.activeRuns().then(runs=>!runs.find(run=>run.runId===${json(liveStart.runId)})?.pendingQuestions?.some(question=>question.questionId===${json(question.questionId)}))`), 'UI answer accepted')
  }
  await settled(evaluate, liveConversation.id, 1)
  assert.deepEqual(await evaluate(`window.scry.conversations.send(${json(liveRequest)})`), { status: 'accepted', runId: liveStart.runId, disposition: 'duplicate' })

  const unknown = await evaluate(`window.scry.conversations.create(${json(fixture.workspace)})`)
  const unknownView = await preview(evaluate, unknown.id, 'codex')
  const unknownRequest = sendRequest(unknownView, 'unknown-command', 'conversation unknown input')
  const unknownRun = await evaluate(`window.scry.conversations.send(${json(unknownRequest)})`)
  const unknownPage = await settled(evaluate, unknown.id, 1, 'unknown')
  assert.equal(unknownPage.summary.blockedReason, undefined, 'a terminal unknown delivery must not block new turns')
  assert.equal(unknownPage.summary.activeRunId, undefined)
  assert.equal(unknownPage.turns[0].delivery.status, 'unknown')
  const unknownReason = unknownPage.turns[0].delivery.reason
  assert.ok(unknownReason, 'the terminal unknown delivery must keep its authoritative reason')
  const inputsAfterUnknown = inputs(fixture).length
  const unknownEntry = `.sidebar [data-conversation-id=${json(unknown.id)}]`
  await wait(() => evaluate(`Boolean(document.querySelector(${json(unknownEntry)}))`), 'unknown logical entry')
  await click(unknownEntry)
  await wait(() => evaluate(`document.querySelector('.unified-conversation')?.dataset.conversationId === ${json(unknown.id)} && document.querySelector('.conversation-chat textarea')?.disabled === false`), 'unknown conversation composer is available')
  const unknownUi = await wait(() => evaluate(`(() => {
    const root = document.querySelector('.conversation-chat')
    const text = root?.textContent ?? ''
    return text.includes(${json('conversation unknown input')}) || text.includes(${json(unknownReason)}) ? { text, notices: [...root.querySelectorAll('.conversation-history-notice')].map(node => node.textContent) } : false
  })()`), 'unknown history is visible')
  assert.ok(unknownUi.text.includes(unknownReason), `unknown delivery must stay visibly marked unknown in history: ${json(unknownUi)}`)
  assert.ok(unknownUi.text.includes('conversation unknown input'), `unknown submitted content must remain visible: ${json(unknownUi)}`)
  const unknownSwitch = await preview(evaluate, unknown.id, 'claude')
  assert.equal(unknownSwitch.continuation.kind, 'fresh')
  assert.deepEqual(unknownSwitch.missingItems, [], 'unconfirmed unknown content is never offered as handoff history')
  assert.equal(inputs(fixture).length, inputsAfterUnknown, 'switching agent preview must not dispatch')
  assert.match(await evaluate(`window.scry.conversations.send(${json(unknownRequest)}).then(()=>'',error=>String(error))`),
    /投递结果尚未确认/)
  assert.equal(inputs(fixture).length, inputsAfterUnknown, 'an unresolved retry must not reach the Provider')
  const alteredUnknown = { ...unknownRequest, prompt: 'conversation unknown input changed' }
  assert.match(await evaluate(`window.scry.conversations.send(${json(alteredUnknown)}).then(()=>'',error=>String(error))`),
    /同一命令 ID 不能替换请求内容或目标/)
  assert.equal(inputs(fixture).length, inputsAfterUnknown, 'an altered retry must not reach the Provider')
  await wait(() => evaluate("document.querySelector('.unified-conversation .clibtn')?.disabled === false"), 'Agent picker remains available after unknown')
  await click('.unified-conversation .clibtn')
  await wait(() => evaluate("Boolean(document.querySelector('.climenu [data-agent-id]'))"), 'Agent picker opened after unknown')
  await click('.climenu .mitem[data-agent-id="claude"]')
  await wait(() => evaluate("document.querySelector('.unified-conversation .clibtn')?.dataset.agentId === 'claude'"), 'switched to claude after unknown')
  const followUpPrompt = 'conversation explicit follow-up after unknown'
  await click('textarea[aria-label="描述任务"]')
  await cdp.send('Input.insertText', { text: followUpPrompt })
  await button('发送')
  await wait(() => evaluate(`document.querySelector('textarea[aria-label="描述任务"]').value === ''`), 'explicit follow-up registered by production IPC')
  const afterUnknown = await settled(evaluate, unknown.id, 2, 'accepted')
  assert.equal(afterUnknown.turns[0].delivery.status, 'unknown')
  assert.equal(afterUnknown.turns[0].delivery.reason, unknownReason)
  assert.equal(afterUnknown.turns[1].delivery.status, 'accepted')
  assert.equal(afterUnknown.summary.blockedReason, undefined)
  const unknownReceipts = inputs(fixture)
  assert.equal(unknownReceipts.length, inputsAfterUnknown + 1, 'the explicit follow-up must reach the Provider exactly once')
  assert.equal(unknownReceipts.filter(receipt => receipt.prompt === 'conversation unknown input').length, 1, 'the unknown command is never delivered twice')
  assert.equal(unknownReceipts.filter(receipt => receipt.prompt === followUpPrompt).length, 1, 'the explicit new command is delivered exactly once')
  const followUp = unknownReceipts.at(-1)
  assert.equal(followUp.providerId, 'claude')
  assert.equal(followUp.prompt, followUpPrompt)
  assert.ok(followUp.historicalContext, 'handoff to another agent must carry the unknown-delivery coverage note')
  assert.match(followUp.historicalContext.text, /Turn 1 has an unknown delivery outcome and its content is not included/)
  assert.ok(!followUp.historicalContext.text.includes('conversation unknown input'), 'unknown content must not be replayed as confirmed history')
  const followUpRequest = { ...sendRequest(await preview(evaluate, unknown.id, 'claude'), afterUnknown.turns[1].commandId, followUpPrompt), permissionMode: 'default' }
  assert.deepEqual(await evaluate(`window.scry.conversations.send(${json(followUpRequest)})`),
    { status: 'accepted', runId: afterUnknown.turns[1].runId, disposition: 'duplicate' })
  assert.match(await evaluate(`window.scry.conversations.send(${json(unknownRequest)}).then(()=>'',error=>String(error))`),
    /投递结果尚未确认/)
  assert.equal(inputs(fixture).length, inputsAfterUnknown + 1, 'retrying either command must not dispatch again')
  // Block the real per-session archive directory with a fixture file while the
  // Provider is awaiting input. Native acceptance proves delivery, while the
  // missing archive must remain visible as a gap in the transcript.
  const archiveFailure = await evaluate(`window.scry.conversations.create(${json(fixture.workspace)})`)
  const archiveRequest = sendRequest(await preview(evaluate, archiveFailure.id, 'codex'), 'archive-failure-command', 'dock badge question smoke')
  const archiveStart = await evaluate(`window.scry.conversations.send(${json(archiveRequest)})`)
  const archiveLive = await wait(() => evaluate(`window.scry.activeRuns().then(runs=>runs.find(run=>run.runId===${json(archiveStart.runId)} && run.pendingQuestions?.length))`), 'accepted input before archive fault')
  const nativeReceipt = archiveLive.items.find(item => item.runtimeMetadata?.inputReceipt?.status === 'accepted')?.runtimeMetadata.inputReceipt
  assert.equal(nativeReceipt?.status, 'accepted', 'the persistence fault must occur after native input acceptance')
  const archivePath = conversationFixtureArchivePath(fixture.userData, fixture.workspace, archiveLive.externalSessionId, `${archiveStart.runId}:provider-turn`)
  const blocker = dirname(archivePath)
  mkdirSync(dirname(blocker), { recursive: true })
  writeFileSync(blocker, 'isolated archive failure fixture', { flag: 'wx' })
  for (let step = 1; step <= 2; step++) {
    const questionId = `${archiveStart.runId}:question:${step}`
    await wait(() => evaluate(`window.scry.activeRuns().then(runs=>runs.find(run=>run.runId===${json(archiveStart.runId)})?.pendingQuestions?.some(question=>question.questionId===${json(questionId)}))`), 'archive-fault question')
    assert.equal(await evaluate(`window.scry.answerQuestion(${json({ runId: archiveStart.runId, questionId, behavior: 'answered', answers: { 'Continue the isolated badge smoke?': 'Continue' } })})`), true)
  }
  const failedArchive = await settled(evaluate, archiveFailure.id, 1, 'accepted')
  assert.equal(failedArchive.summary.blockedReason, undefined)
  assert.ok(failedArchive.turns[0].unavailableReason)
  assert.equal(failedArchive.turns[0].history, undefined)
  assert.deepEqual(ledger(fixture, archiveFailure.id).turns[0].items, [])
  assert.equal(existsSync(archivePath), false)
  const handoff = await preview(evaluate, archiveFailure.id, 'claude')
  assert.deepEqual(handoff.missingItems, [], 'unarchived content cannot become handoff text')
  const invocationCount = inputs(fixture).length
  assert.deepEqual(await evaluate(`window.scry.conversations.send(${json(archiveRequest)})`),
    { status: 'accepted', runId: archiveStart.runId, disposition: 'duplicate' })
  assert.equal(inputs(fixture).length, invocationCount, 'a retry after archive failure must not re-enter the Provider')
  return { test: 'production unified conversation UI and IPC', id, unknownId: unknown.id,
    unknown: { id: unknown.id, runId: unknownRun.runId, reason: unknownReason, request: unknownRequest,
      followUp: { commandId: afterUnknown.turns[1].commandId, runId: afterUnknown.turns[1].runId, prompt: followUpPrompt, providerId: 'claude' } },
    archiveFailure: { id: archiveFailure.id, runId: archiveStart.runId, nativeReceipt, delivery: failedArchive.turns[0].delivery },
    duplicate, nativeFork, management, deletion, piSwitch, images, runIds: final.turns.map((turn) => turn.runId), receipts: inputs(fixture), screenshots }
}
