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
  const liveRevision = (await read(evaluate, liveConversation.id)).summary.revision
  assert.match(await evaluate(`window.scry.conversations.update(${json(liveConversation.id)},${liveRevision},{kind:'archive',archived:true}).then(()=>'',error=>String(error))`), /运行|投递未收敛/)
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
  await wait(() => evaluate("Boolean(document.querySelector('.conversation-chat .run-status'))"), 'pending question has a visible composer entry')
  await click('.conversation-chat .run-status')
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
  assert.ok(unknownPage.summary.blockedReason)
  const unknownEntry = `.sidebar [data-conversation-id=${json(unknown.id)}]`
  await wait(() => evaluate(`Boolean(document.querySelector(${json(unknownEntry)}))`), 'unknown logical entry')
  await click(unknownEntry)
  await wait(() => evaluate(`document.querySelector('.conversation-chat .composer-notice')?.textContent.includes(${json(unknownPage.summary.blockedReason)})`), 'unknown delivery remains visible even without a draft')
  assert.equal(await evaluate("document.querySelector('.conversation-chat textarea').value"), '')
  assert.equal(await evaluate("document.querySelector('.conversation-chat .send').disabled"), true)
  assert.equal(await evaluate(`window.scry.conversations.preview(${json(unknown.id)},{providerId:'claude'}).then(()=>false,()=>true)`), true)
  // An unknown attempt carries no delivery evidence: retrying it is refused as unresolved
  // and never re-dispatched, because claiming `accepted` would invent a delivery.
  const inputsBeforeUnknownRetry = inputs(fixture).length
  assert.match(await evaluate(`window.scry.conversations.send(${json(unknownRequest)}).then(()=>'',error=>String(error))`),
    /投递结果尚未确认/)
  assert.equal(inputs(fixture).length, inputsBeforeUnknownRetry, 'an unresolved retry must not reach the Provider')
  // Block the real per-session archive directory with a fixture file while the
  // Provider is awaiting input. Native acceptance must not survive as accepted
  // coverage when production persistence fails (including its terminal cleanup).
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
  const failedArchive = await settled(evaluate, archiveFailure.id, 1, 'unknown')
  assert.ok(failedArchive.summary.blockedReason)
  assert.equal(failedArchive.turns[0].history, undefined)
  assert.deepEqual(ledger(fixture, archiveFailure.id).turns[0].items, [])
  assert.equal(existsSync(archivePath), false)
  assert.equal(await evaluate(`window.scry.conversations.preview(${json(archiveFailure.id)},{providerId:'claude'}).then(()=>false,()=>true)`), true)
  const invocationCount = inputs(fixture).length
  // The delivery could not be proven from the archive evidence, so a retry reports it as
  // unresolved instead of replaying it as accepted, and it never re-enters the Provider.
  assert.match(await evaluate(`window.scry.conversations.send(${json(archiveRequest)}).then(()=>'',error=>String(error))`),
    /投递结果尚未确认/)
  assert.equal(inputs(fixture).length, invocationCount, 'an unresolved archive retry must not reach the Provider')
  return { test: 'production unified conversation UI and IPC', id, unknownId: unknown.id,
    archiveFailure: { id: archiveFailure.id, runId: archiveStart.runId, nativeReceipt, delivery: failedArchive.turns[0].delivery },
    duplicate, nativeFork, management, deletion, piSwitch, images, runIds: final.turns.map((turn) => turn.runId), receipts: inputs(fixture), screenshots }
}
