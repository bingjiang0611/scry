import { randomUUID } from 'node:crypto'
import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { DevCliError, EXIT_AWAITING_INPUT, EXIT_ERROR, EXIT_UNKNOWN_TIMEOUT } from './protocol.mjs'
import { uiRecord, withUiSession } from './ui.mjs'

/** @typedef {import('./ui.mjs').UiOptions} UiOptions */
/** @typedef {import('./ui.mjs').UiSession} UiSession */
/** @typedef {{id: string, cwd: string, revision: number, turnCount: number, activeRunId?: string, lastTurn?: {runId: string}, lastRunOutcome?: Terminal}} Summary */
/** @typedef {{id: string, providerId: string, agentProfileId?: string}} Binding */
/** @typedef {{status: 'pending'|'unknown'|'not_sent'|'accepted'|'imported', reason?: string, outcome?: Terminal, nativeItems?: {runId: string, itemId: string, contentHash: string}[]}} Delivery */
/** @typedef {{ordinal: number, runId: string, bindingId: string, providerId: string, commandId?: string, delivery: Delivery, history?: {userText: string, items: TraceEvent[], error?: string}, unavailableReason?: string}} Turn */
/** @typedef {{summary: Summary, bindings: Binding[], turns: Turn[], nextBeforeOrdinal?: number}} ConversationPage */
/** @typedef {{runId: string, conversationId?: string, providerId?: string, agentProfileId?: string, cwd?: string, sessionId?: string, externalSessionId?: string, done: boolean, providerSettled?: boolean, userText: string, items: TraceEvent[], error?: string, pendingQuestions?: Question[]}} ActiveRun */
/** @typedef {{id: string, runId: string, kind: string, stage: string, text?: string, agentId?: string|null, parentToolUseId?: string|null, messageId?: string, runtimeMetadata?: {codexItemId?: string, replacesStreamedText?: boolean}, modelContent?: ModelContent}} TraceEvent */
/** @typedef {{encoding: string, sourceCompleteness: string, redaction?: string, storage: string, content?: string, source?: string, contentRef?: { encoding: string, bytes: number }}} ModelContent */
/** @typedef {{runId: string, questionId: string, providerId?: string, source?: string, questions: {question: string, allowCustomAnswer?: boolean, options: {label: string, answerValue?: string}[]}[]}} Question */
/** @typedef {'completed'|'failed'|'cancelled'|'interrupted'} Terminal */
/** @typedef {UiOptions & {runId?: string, convId?: string}} RunOptions */
/** @typedef {RunOptions & {stream?: boolean, signal?: AbortSignal, onEvent?: (event: Record<string, unknown>) => void}} WaitOptions */

/** @typedef {import('./chat.mjs').Intent} Intent */
/** @typedef {import('./chat.mjs').SendReceipt} SendReceipt */
/** @typedef {{path: string, receiptPath: string}} SendJournal */

/** Publish a complete intent before dispatch and never replace a different intent. @param {string} path @param {unknown} value */
export async function publish(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 })
    try { await link(tmp, path); return true } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
  } finally { await rm(tmp, { force: true }) }
}

/** @template T @param {string} path @returns {Promise<T|null>} */
export async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** @param {UiOptions} options @param {Intent} intent @param {string} [reason] */
export function unresolved(options, intent, reason) {
  return new DevCliError('Send outcome unknown; the command was not resent', {
    code: 'send_receipt_unknown', exitCode: EXIT_UNKNOWN_TIMEOUT, retryable: true,
    hint: `Recover with the same --command-id ${intent.commandId}; do not send with a new ID.`,
    details: { ...intent, issue: reason, instance: options.id }
  })
}

/** @param {UiOptions & {signal?: AbortSignal}} options @param {Intent} intent @param {SendJournal} journal @param {string} [reason] @returns {Promise<SendReceipt>} */
export async function recover(options, intent, { path, receiptPath }, reason) {
  const deadline = Date.now() + Math.min(options.timeoutMs ?? 5_000, 5_000)
  do {
    options.signal?.throwIfAborted()
    /** @type {SendReceipt|null} */
    const receipt = await readJson(receiptPath)
    if (receipt) return receipt
    if (intent.via === 'ui') break
    if (!intent.conversationId) {
      // The exclusive intent may still be waiting for its conversation creation reply.
      intent = await readJson(path) ?? intent
    }
    try {
      if (intent.conversationId) {
        const { conversationId, commandId } = intent
        const page = await withUiSession(options.repoRoot, options.id, session => readPages(session, conversationId,
          turn => turn.commandId === commandId), Math.max(1, deadline - Date.now()), options.signal)
        const turn = page.turns.find(turn => turn.commandId === commandId)
        if (turn) return { conversationId, commandId, runId: turn.runId,
          sendStatus: turn.delivery.status === 'not_sent' ? 'not_sent' : 'accepted', deliveryStatus: turn.delivery.status,
          proofChannel: 'preload-rpc', recovered: true, ...(turn.delivery.status === 'not_sent' ? { reason: turn.delivery.reason, exitCode: EXIT_ERROR } : {}) }
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      reason = error.message
    }
    await delay(Math.max(0, Math.min(100, deadline - Date.now())), undefined, { signal: options.signal })
  } while (Date.now() < deadline)
  throw unresolved(options, intent, reason)
}

const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

/** Read the whole cursor chain, or stop as soon as the requested turn is found. @param {UiSession} session @param {string} convId @param {(turn: Turn) => boolean} [find] @param {ConversationPage} [first] */
export async function readPages(session, convId, find, first) {
  /** @type {ConversationPage} */
  const page = first ?? await session.rpc('conversations.read', [convId])
  let current = page
  const pages = [page]
  const cursors = new Set()
  while (current.nextBeforeOrdinal !== undefined && !current.turns.some(turn => find?.(turn))) {
    const cursor = current.nextBeforeOrdinal
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursors.has(cursor)) throw new Error('Invalid or repeated conversation history cursor')
    cursors.add(cursor)
    current = await session.rpc('conversations.read', [convId, cursor])
    pages.push(current)
  }
  return { ...page, turns: pages.reverse().flatMap(value => value.turns), nextBeforeOrdinal: current.nextBeforeOrdinal }
}

/** @param {UiSession} session @param {string} runId @param {string} [workspace] */
async function locateConversation(session, runId, workspace) {
  const projects = await session.rpc('listProjects')
  const cwds = new Set([workspace, ...projects.map(project => project.cwd)].filter(Boolean))
  const candidates = []
  for (const cwd of cwds) candidates.push(...await session.rpc('conversations.list', [cwd]))
  const direct = candidates.filter(summary => summary.activeRunId === runId || summary.lastTurn?.runId === runId)
  for (const summary of [...direct, ...candidates.filter(item => !direct.includes(item) && item.turnCount > 0)]) {
    const page = await readPages(session, summary.id, turn => turn.runId === runId)
    if (page.turns.some(turn => turn.runId === runId) || page.summary.activeRunId === runId) return page
  }
  return null
}

/** @param {UiSession} session @param {{runId?: string, convId?: string, workspace?: string}} options */
export async function observeRun(session, { runId, convId, workspace }) {
  /** @type {ActiveRun[]} */
  const runs = await session.rpc('activeRuns')
  const matchingLive = runId ? runs.find(run => run.runId === runId) : runs.find(run => run.conversationId === convId && !run.done)
  if (convId && matchingLive?.conversationId && matchingLive.conversationId !== convId) {
    throw new DevCliError('Run belongs to a different conversation', { code: 'run_conversation_mismatch' })
  }
  const conversationId = convId ?? matchingLive?.conversationId
  const pending = matchingLive && !matchingLive.done ? (matchingLive.pendingQuestions ?? []).filter(q => q.runId === matchingLive.runId) : []
  if (pending.length) {
    return { conversationId: conversationId ?? null, runId: matchingLive.runId, status: 'awaiting_input', terminal: false,
      outcome: null, deliveryStatus: null, questions: pending, delivery: null, unavailableReason: null,
      error: matchingLive.error ?? null, turn: undefined, live: matchingLive }
  }
  const page = conversationId
    ? runId ? await readPages(session, conversationId, turn => turn.runId === runId) : await session.rpc('conversations.read', [conversationId])
    : runId ? await locateConversation(session, runId, workspace) : null
  const id = runId ?? matchingLive?.runId ?? page?.summary.activeRunId ?? page?.summary.lastTurn?.runId
  const turn = page?.turns.find(item => item.runId === id)
  const live = runs.find(item => item.runId === id)
  const questions = live && !live.done ? (live.pendingQuestions ?? []).filter(question => question.runId === id) : []
  const deliveryStatus = turn?.delivery.status ?? null
  const outcome = turn?.delivery.status === 'accepted' ? turn.delivery.outcome
    : turn && page?.summary.lastTurn?.runId === id ? page.summary.lastRunOutcome : undefined
  const matchingTerminal = terminal.has(outcome) ? /** @type {Terminal} */ (outcome) : null
  // The run can be provider-settled while the host is still archiving it. Only the durable
  // outcome for this exact run is terminal, never dispatch acceptance or ActiveRun.done.
  const status = matchingTerminal ?? (questions.length ? 'awaiting_input'
    : live ? live.done ? 'settling' : 'running' : deliveryStatus === 'not_sent' ? 'not_sent' : 'unknown')
  return { conversationId: page?.summary.id ?? conversationId ?? null, runId: id ?? null, status,
    terminal: !!matchingTerminal, outcome: matchingTerminal, deliveryStatus, questions,
    delivery: turn?.delivery ?? null, unavailableReason: turn?.unavailableReason ?? null,
    error: turn?.history?.error ?? live?.error ?? null, turn, live }
}

/** @param {ReturnType<typeof observeRun> extends Promise<infer T> ? T : never} observation */
function statusData({ turn, live, ...result }) {
  return { ...result, proofChannel: 'preload-rpc' }
}

/** @param {RunOptions} options */
export async function chatStatus({ repoRoot, id, runId, convId }) {
  if (!runId && !convId) throw new TypeError('A runId or conversation ID is required')
  const { paths } = uiRecord({ repoRoot, id })
  return withUiSession(repoRoot, id, async session => statusData(await observeRun(session, { runId, convId, workspace: paths.workspace })))
}

/** @param {WaitOptions} options */
export async function chatWait({ repoRoot, id, runId, convId, timeoutMs = 120_000, stream = false, onEvent, signal }) {
  if (!runId && !convId) throw new TypeError('A runId or conversation ID is required')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid wait timeout')
  const { paths } = uiRecord({ repoRoot, id })
  const end = Date.now() + timeoutMs
  const seen = new Map()
  let lastState
  let lastError
  while (Date.now() < end) {
    signal?.throwIfAborted()
    let observation, body
    try {
      // Each sample has its own session so a reload does not strand a long-lived CDP socket.
      // Do not subscribe/ack/unsubscribe: the renderer owns the scoped stream and its backpressure.
      const sample = await withUiSession(repoRoot, id, async session => {
        const observation = await observeRun(session, { runId, convId, workspace: paths.workspace })
        const body = observation.terminal && observation.turn ? await turnText(session, observation.turn, observation.conversationId) : null
        return { observation, body }
      }, Math.max(1, end - Date.now()), signal)
      observation = sample.observation
      body = sample.body
    } catch (error) {
      signal?.throwIfAborted()
      if (!error.retryable && !/Execution context|Cannot find context|WebSocket|Target closed|Inspected target navigated/i.test(error.message)) throw error
      lastError = error.message
    }
    if (observation) {
      lastError = null
      runId ??= observation.runId ?? undefined
      convId ??= observation.conversationId ?? undefined
      const result = statusData(observation)
      const state = `${result.status}/${result.deliveryStatus}`
      if (stream || onEvent) {
        if (state !== lastState) onEvent?.({ type: 'status', ...result, coverage: 'read_only_poll' })
        const events = observation.turn?.history?.items ?? observation.live?.items ?? []
        for (const event of events) {
          if (event.runId !== observation.runId || !event.id) continue
          const signature = JSON.stringify(event)
          if (seen.get(event.id) === signature) continue
          const update = seen.has(event.id)
          seen.set(event.id, signature)
          onEvent?.({ type: 'trace', event, update, coverage: 'read_only_poll' })
        }
      }
      lastState = state
      if (result.terminal || result.status === 'awaiting_input' || result.status === 'not_sent') {
        const exitCode = result.status === 'awaiting_input' ? EXIT_AWAITING_INPUT : result.status === 'completed' ? 0 : EXIT_ERROR
        return { ...result, ...(body ?? {}), exitCode, ...(stream ? { streamCoverage: 'read_only_poll' } : {}) }
      }
    }
    await delay(Math.max(0, Math.min(200, end - Date.now())), undefined, { signal })
  }
  throw new DevCliError('Run outcome is still unknown; the run was not cancelled', {
    code: 'run_wait_timeout', exitCode: EXIT_UNKNOWN_TIMEOUT, retryable: true,
    hint: 'Use chat wait with the same run ID; do not resend the prompt.', details: { runId, conversationId: convId, lastState, lastError }
  })
}

/** @param {UiOptions & {runId?: string}} options */
export async function chatQuestions({ repoRoot, id, runId }) {
  return withUiSession(repoRoot, id, async session => {
    /** @type {ActiveRun[]} */
    const active = await session.rpc('activeRuns')
    const questions = active.filter(run => !run.done && (!runId || run.runId === runId)).flatMap(run => run.pendingQuestions ?? [])
    return { questions, proofChannel: 'preload-rpc' }
  })
}

/** @param {UiOptions & {questionId: string, answer: string | Record<string, string>}} options */
export async function chatAnswer({ repoRoot, id, questionId, answer }) {
  return withUiSession(repoRoot, id, async session => {
    /** @type {ActiveRun[]} */
    const active = await session.rpc('activeRuns')
    const matches = active.filter(run => !run.done).flatMap(run => run.pendingQuestions ?? []).filter(q => q.questionId === questionId)
    if (matches.length !== 1) throw new DevCliError('Question is missing or not unique', { code: 'question_not_pending', details: { questionId } })
    const request = matches[0]
    let answers = answer
    if (typeof answer === 'string') {
      if (answer.trimStart().startsWith('{')) answers = JSON.parse(answer)
      else {
        if (request.questions.length !== 1) throw new TypeError('Multiple questions require a JSON object keyed by the full question text')
        answers = { [request.questions[0].question]: answer }
      }
    }
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length !== request.questions.length) {
      throw new TypeError('Answers must cover exactly the pending questions')
    }
    const custom = []
    const values = Object.fromEntries(request.questions.map(question => {
      const raw = Object.hasOwn(answers, question.question) && answers[question.question]
      if (typeof raw !== 'string' || !raw.trim()) throw new TypeError(`Answer missing for ${question.question}`)
      const value = raw.trim()
      const option = question.options.find(item => item.label === value || item.answerValue === value)
      if (!option) {
        if (question.allowCustomAnswer === false) throw new TypeError(`Answer must match a permitted choice for ${question.question}`)
        custom.push(question.question)
      }
      return [question.question, option?.answerValue ?? value]
    }))
    const nativeCustom = request.providerId === 'pi' && custom.length > 0
    const answered = await session.rpc('answerQuestion', [{ runId: request.runId, questionId, behavior: 'answered', answers: values,
      ...(nativeCustom && request.source === 'pi_extension_ui:select' ? { nativeCustomAnswer: true } : {}),
      ...(nativeCustom && request.source === 'pi_questionnaire' ? { nativeCustomAnswers: custom } : {}) }])
    if (answered !== true) throw new DevCliError('The host did not accept the answer', { code: 'question_not_answered', details: { questionId, runId: request.runId } })
    return { questionId, runId: request.runId, answered, proofChannel: 'preload-rpc' }
  })
}

/** @param {UiSession} session @param {TraceEvent} event */
async function assistantBody(session, event) {
  const body = event.modelContent
  if (!body) {
    if (typeof event.text !== 'string') throw new Error('Assistant text is missing')
    return event.text
  }
  if (body.encoding !== 'utf8' || body.sourceCompleteness !== 'complete' || body.redaction === 'failed') {
    throw new Error('Assistant body is incomplete; preview is not the full text')
  }
  if (!body.contentRef) {
    if (body.storage !== 'complete' || typeof body.content !== 'string') throw new Error('Only an assistant preview is available')
    return body.content
  }
  const ref = body.contentRef
  if (body.source !== 'app-trace' || ref.encoding !== 'utf8' || !Number.isSafeInteger(ref.bytes) || ref.bytes > 4 * 1024 * 1024) {
    throw new Error('Unsupported assistant body reference or history budget exceeded')
  }
  const chunks = []
  let offset = 0
  while (offset < ref.bytes) {
    const page = await session.rpc('recorderContentPage', [{ source: 'app-trace', ref, offset }])
    const chunk = Buffer.from(page.dataBase64, 'base64')
    if (!chunk.length || page.nextOffset !== offset + chunk.length || page.nextOffset > ref.bytes || page.hasMore !== (page.nextOffset < ref.bytes)) {
      throw new Error('Assistant body reference could not be read completely')
    }
    chunks.push(chunk)
    offset = page.nextOffset
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

/** @param {UiSession} session @param {Turn} turn @param {string} [convId] */
export async function turnText(session, turn, convId) {
  const refs = turn.delivery.nativeItems?.filter(ref => /^assistant(?::[1-9]\d*)?$/.test(ref.itemId)) ?? []
  if (convId && refs.length) {
    try {
      const texts = []
      for (const ref of refs) {
        if (ref.runId !== turn.runId) throw new Error('Assistant reference belongs to another run')
        const text = await session.rpc('conversations.readItem', [convId, ref])
        if (typeof text !== 'string') throw new Error('Assistant reference did not resolve to text')
        texts.push(text)
      }
      return { assistantText: texts.join('\n\n') }
    } catch (error) { return { assistantText: null, unavailableReason: error.message } }
  }
  if (!turn.history) return { assistantText: null, unavailableReason: turn.unavailableReason ?? 'Turn history was not returned' }
  /** @type {{ key: string, events: { text: string, stage: string, replaces?: boolean }[] }[]} */
  const groups = []
  let prior
  let bytes = 0
  try {
    for (const event of turn.history.items) {
      if (event.kind !== 'model' || !['text', 'text_delta'].includes(event.stage) || event.agentId != null || event.parentToolUseId != null) {
        prior = undefined
        continue
      }
      if (event.runId !== turn.runId) throw new Error('Assistant event belongs to another run')
      const text = await assistantBody(session, event)
      bytes += Buffer.byteLength(text)
      if (bytes > 4 * 1024 * 1024) throw new Error('Assistant text exceeds history read budget')
      const key = JSON.stringify([event.messageId ?? null, event.runtimeMetadata?.codexItemId ?? null])
      const replaces = event.stage === 'text' && event.runtimeMetadata?.replacesStreamedText === true
      // A final replacement can arrive after non-text events. Replace the matching message,
      // rather than displaying both its deltas and the authoritative final body.
      const matching = replaces && event.messageId ? groups.filter(group => group.key === key) : []
      if (matching.length) {
        matching[0].events = [{ text, stage: event.stage, replaces }]
        for (const duplicate of matching.slice(1)) duplicate.events = []
        prior = matching[0]
      } else {
        if (!prior || prior.key !== key) {
          prior = { key, events: [] }
          groups.push(prior)
        }
        prior.events.push({ text, stage: event.stage, replaces })
      }
    }
    const assistantText = groups.map(({ events }) => {
      const final = events.findLast(event => event.replaces)
      if (final) return final.text
      const deltas = events.filter(event => event.stage === 'text_delta').map(event => event.text).join('')
      return events.filter(event => !(event.stage === 'text' && deltas && event.text === deltas)).map(event => event.text).join('')
    }).filter(Boolean).join('\n\n')
    return { assistantText }
  } catch (error) {
    return { assistantText: null, unavailableReason: error.message }
  }
}
