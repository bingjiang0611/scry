import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DevCliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_GUARDRAIL, EXIT_NOT_FOUND, EXIT_UNKNOWN_TIMEOUT, resolveCallerPath } from './protocol.mjs'
import { assertWritableTarget, writeAtomicJson } from './registry.mjs'
import { uiRecord, withUiSession } from './ui.mjs'
import { uiAttachImages, uiNewChat, uiSelectModel, uiSelectPermission, uiSelectProject, uiSelectProvider, uiSend } from './ui-actions.mjs'
import { chatWait, observeRun, publish, readJson, readPages, recover, turnText, unresolved } from './chat-stream.mjs'

export { chatAnswer, chatQuestions, chatStatus, chatWait } from './chat-stream.mjs'

/** @typedef {import('./ui.mjs').UiOptions} Options */
/** @typedef {import('./ui.mjs').UiSession} UiSession */
/** @typedef {import('./chat-stream.mjs').ConversationPage} ConversationPage */
/** @typedef {import('./chat-stream.mjs').WaitOptions['onEvent']} EventSink */
/** @typedef {import('./chat-stream.mjs').Summary} Summary */
/** @typedef {{kind: 'image', name: string, mimeType: 'image/png'|'image/jpeg'|'image/gif'|'image/webp', size: number, dataBase64: string}} Attachment */
/** @typedef {import('./ui-actions.mjs').ModelRef} ModelRef */
/** @typedef {Options & {workspace?: string, provider?: string, profile?: string}} TargetOptions */
/** @typedef {TargetOptions & {prompt: string, convId?: string, model?: string | ModelRef, effort?: string, permission?: string, attach?: string | string[], via?: 'rpc'|'ui', wait?: boolean, stream?: boolean, signal?: AbortSignal, onEvent?: EventSink, commandId?: string}} SendOptions */
/** @typedef {{commandId: string, conversationId: string|null, requestHash: string, via: 'rpc'|'ui', createdAt: string}} Intent */
/** @typedef {{conversationId: string|null, commandId: string, runId: string|null, sendStatus: string, deliveryStatus: string|null, proofChannel: string, recovered?: boolean, reason?: string, exitCode?: number, steps?: unknown[]}} SendReceipt */

const rpcProof = 'preload-rpc'

/** @param {Options} options @param {string} [explicit] */
function workspaceOf(options, explicit) {
  const cwd = explicit ? resolveCallerPath(explicit) : uiRecord(options).paths.workspace
  if (!cwd) throw new DevCliError('No workspace was specified or registered', { code: 'workspace_missing' })
  assertWritableTarget(cwd)
  return cwd
}

/** @param {Options} options */
export const chatProviders = ({ repoRoot, id }) => withUiSession(repoRoot, id, async session => {
  const detectFast = await session.rpc('detectFast')
  const [detect, providerDescriptors] = await Promise.all([session.rpc('detect'), session.rpc('providerDescriptors')])
  return { detectFast, detect, providerDescriptors, proofChannel: rpcProof }
})

/** @param {Options & {provider: string, profile?: string, cwd?: string}} options */
export const chatControls = options => withUiSession(options.repoRoot, options.id, async session => {
  const target = await targetFor(session, { provider: options.provider, profile: options.profile })
  const context = { ...target, cwd: workspaceOf(options, options.cwd) }
  const catalog = await session.rpc('runControls', [context])
  return { ...catalog, context, proofChannel: rpcProof }
})

/** Creation only stores cwd; the first send chooses the binding. @param {TargetOptions} options */
export const chatNew = options => withUiSession(options.repoRoot, options.id, async session => {
  /** @type {Summary} */
  const summary = await session.rpc('conversations.create', [workspaceOf(options, options.workspace)])
  return { ...summary, conversationId: summary.id, proofChannel: rpcProof,
    ...(options.provider || options.profile ? { requestedTarget: { providerId: options.provider, agentProfileId: options.profile }, bindingDeferred: true } : {}) }
})

/** @param {Options & {workspace?: string}} options */
export const chatList = options => withUiSession(options.repoRoot, options.id, async session => ({
  conversations: await session.rpc('conversations.list', [workspaceOf(options, options.workspace)]), proofChannel: rpcProof
}))

/** @param {Options & {convId: string, withItems?: boolean}} options */
export const chatRead = ({ repoRoot, id, convId, withItems = false }) => withUiSession(repoRoot, id, async session => {
  const page = await readPages(session, convId)
  const turns = []
  for (const turn of page.turns) {
    const { history, ...metadata } = turn
    const text = await turnText(session, turn, convId)
    const { items, ...historyMetadata } = history ?? {}
    turns.push({ ...metadata, ...text,
      ...(history ? { history: { ...historyMetadata, ...(withItems ? { items } : {}) } } : {}) })
  }
  return { ...page, turns, proofChannel: rpcProof }
})

/** @param {Options & {convId: string}} options */
export const chatQueue = ({ repoRoot, id, convId }) => withUiSession(repoRoot, id, async session => {
  /** @type {ConversationPage} */
  const page = await session.rpc('conversations.read', [convId])
  const last = page.turns.at(-1)
  const binding = page.bindings.find(item => item.id === last?.bindingId)
  const queue = await session.rpc('hostQueue', [{ sessionId: convId, cwd: page.summary.cwd,
    ...(binding ? { providerId: binding.providerId, ...(binding.agentProfileId ? { agentProfileId: binding.agentProfileId } : {}) } : {}) }])
  return { ...queue, conversationId: convId, proofChannel: rpcProof }
})

/** @param {Options & {convId: string, prompt: string}} options */
export const chatSteer = ({ repoRoot, id, convId, prompt }) => withUiSession(repoRoot, id, async session => {
  if (!prompt?.trim()) throw new TypeError('Steer requires a nonempty prompt')
  const { live } = await observeRun(session, { convId })
  const identity = { conversationId: convId, runId: live?.runId ?? null, providerId: live?.providerId,
    agentProfileId: live?.agentProfileId, sessionId: live?.sessionId, externalSessionId: live?.externalSessionId }
  const messageId = randomUUID()
  if (!live || live.conversationId !== convId || live.done || live.providerSettled || !live.providerId || !live.externalSessionId || !live.cwd) {
    return { ...identity, messageId, status: 'not_sent', reason: 'No steerable live run with a proven native session', proofChannel: rpcProof, exitCode: EXIT_ERROR }
  }
  let result
  try {
    result = await session.rpc('steer', [{ runId: live.runId, providerId: live.providerId, agentProfileId: live.agentProfileId,
      cwd: live.cwd, expectedExternalSessionId: live.externalSessionId, messageId, prompt, attachments: [] }])
  } catch (error) {
    return { ...identity, messageId, status: 'unknown', reason: error.message, proofChannel: rpcProof, exitCode: EXIT_UNKNOWN_TIMEOUT }
  }
  const status = ['accepted', 'restarted', 'unknown'].includes(result?.status) ? result.status
    : ['not_sent', 'rejected', 'unavailable'].includes(result?.status) ? 'not_sent' : 'unknown'
  return { ...identity, messageId, ...result, providerStatus: result?.status, status, proofChannel: rpcProof,
    ...(status === 'not_sent' ? { exitCode: EXIT_ERROR } : status === 'unknown' ? { exitCode: EXIT_UNKNOWN_TIMEOUT } : {}) }
})

/** @param {Options & {runId: string}} options */
export const chatStop = ({ repoRoot, id, runId }) => withUiSession(repoRoot, id, async session => ({
  runId, stopRequested: await session.rpc('stop', [runId]), proofChannel: rpcProof
}))

/** @param {Options & {convId: string, fromRunId: string}} options */
export const chatFork = ({ repoRoot, id, convId, fromRunId }) => withUiSession(repoRoot, id, async session => {
  const page = await readPages(session, convId, turn => turn.runId === fromRunId)
  if (!page.turns.some(turn => turn.runId === fromRunId)) throw new DevCliError('Source turn not found', { code: 'run_not_found', exitCode: EXIT_NOT_FOUND })
  const commandId = randomUUID()
  /** @type {Summary} */
  const conversation = await session.rpc('conversations.fork', [{ conversationId: convId,
    expectedRevision: page.summary.revision, sourceRunId: fromRunId, commandId }])
  return { conversationId: conversation.id, conversation, commandId, proofChannel: rpcProof }
})

/** @param {Options & {convId: string, ordinal: number}} options */
export const chatRewind = ({ repoRoot, id, convId, ordinal }) => withUiSession(repoRoot, id, async session => {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new TypeError('Invalid turn ordinal')
  const page = await readPages(session, convId, turn => turn.ordinal === ordinal)
  const turn = page.turns.find(turn => turn.ordinal === ordinal)
  if (!turn) throw new DevCliError('Turn ordinal not found', { code: 'turn_not_found', exitCode: EXIT_NOT_FOUND, details: { convId, ordinal } })
  // PROVIDER_REWIND_SUPPORT in shared/provider.ts; the host also verifies adapter support,
  // native session identity and archive boundaries at the mutation point.
  if (turn.providerId !== 'codex') throw new DevCliError('Provider does not support native rewind', {
    code: 'rewind_unsupported_provider', exitCode: EXIT_GUARDRAIL, details: { providerId: turn.providerId, runId: turn.runId }
  })
  const result = await session.rpc('rewindRun', [turn.runId])
  if (result?.status !== 'rewound') return { conversationId: convId, runId: turn.runId, ...result, affected: null, proofChannel: rpcProof }
  const after = await readPages(session, convId)
  const remaining = new Set(after.turns.map(turn => turn.runId))
  const affected = page.turns.filter(item => item.ordinal >= ordinal && !remaining.has(item.runId))
  return { conversationId: convId, runId: turn.runId, ...result, affected: affected.length ? {
    fromOrdinal: affected[0].ordinal, toOrdinal: affected.at(-1).ordinal, runIds: affected.map(item => item.runId)
  } : null, proofChannel: rpcProof }
})

/** @param {Options & {convId: string}} options */
export const chatDelete = ({ repoRoot, id, convId }) => withUiSession(repoRoot, id, async session => {
  const preview = await session.rpc('conversations.previewDeletion', [convId])
  if (preview?.conversationId !== convId || typeof preview.fingerprint !== 'string' || !preview.fingerprint.trim()) {
    throw new DevCliError('Deletion preview did not authorize this conversation', { code: 'deletion_preview_invalid', exitCode: EXIT_GUARDRAIL })
  }
  const result = await session.rpc('conversations.delete', [convId, preview.fingerprint])
  return { conversationId: convId, preview, result, proofChannel: rpcProof }
})

/** @param {Buffer} bytes @returns {Attachment['mimeType']|undefined} */
function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

/** The preload accepts image attachments only. Carry UTF-8 files losslessly as named prompt blocks. @param {string} prompt @param {string | string[]} [attach] */
async function inputs(prompt, attach) {
  /** @type {Attachment[]} */
  const images = []
  const blocks = []
  let total = 0
  for (const input of typeof attach === 'string' ? [attach] : attach ?? []) {
    const path = resolveCallerPath(input)
    const file = await open(path, 'r')
    let bytes
    try {
      const budget = 20 * 1024 * 1024 - total
      const info = await file.stat()
      if (!info.isFile() || info.size > budget) throw new DevCliError('Attachment is not a file or exceeds the CLI read budget', {
        code: 'attachment_invalid', details: { path }
      })
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(info.size + 1), position: 0 })
      if (bytesRead !== info.size) throw new DevCliError('Attachment changed while reading', { code: 'attachment_changed', details: { path } })
      bytes = buffer.subarray(0, bytesRead)
    } finally { await file.close() }
    total += bytes.length
    const mimeType = imageMime(bytes)
    if (mimeType) {
      images.push({ kind: 'image', name: basename(path), mimeType, size: bytes.length, dataBase64: bytes.toString('base64') })
    } else {
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        if (text.includes('\0')) throw new Error('Binary data')
        blocks.push(`--- attachment ${JSON.stringify(basename(path))} (${bytes.length} UTF-8 bytes) ---\n${text}\n--- end attachment ---`)
      } catch { throw new DevCliError('Attachment must be a supported image or UTF-8 text file', { code: 'attachment_invalid', details: { path } }) }
    }
  }
  const text = [prompt, ...blocks].join('\n\n')
  if (!text.trim() && !images.length) throw new TypeError('A prompt or an attachment is required')
  return { prompt: text, images }
}

/** @param {string} root @param {Attachment[]} images @param {(files: string[]) => ReturnType<typeof uiAttachImages>} attach */
async function attachValidatedImages(root, images, attach) {
  const directory = await mkdtemp(join(root, 'tmp-attachments-'))
  try {
    const files = []
    for (const [index, image] of images.entries()) {
      // Preserve the basename passed to the composer, including its extension.
      const folder = join(directory, String(index))
      await mkdir(folder, { mode: 0o700 })
      const path = join(folder, image.name)
      await writeFile(path, Buffer.from(image.dataBase64, 'base64'), { flag: 'wx', mode: 0o600 })
      files.push(path)
    }
    return await attach(files)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** @param {UiSession} session @param {Pick<SendOptions, 'provider'|'profile'|'model'|'effort'|'permission'>} options @param {ConversationPage} [page] */
async function targetFor(session, { provider, profile, model, effort, permission }, page) {
  const binding = page?.bindings.find(item => item.id === page.turns.at(-1)?.bindingId)
  const profileProvider = profile?.startsWith('rotom:') ? 'rotom' : profile?.startsWith('pi:') ? 'pi' : undefined
  if (provider && profileProvider && provider !== profileProvider) {
    throw new DevCliError('Provider and profile do not match', { code: 'invalid_provider' })
  }
  const providerId = provider ?? profileProvider ?? binding?.providerId ??
    (await session.rpc('detectFast')).find(agent => !agent.unavailableReason)?.id?.split(':')[0]
  if (!providerId) throw new DevCliError('No available Provider; specify --provider', { code: 'provider_missing' })
  let agentProfileId = profile ?? (binding?.providerId === providerId ? binding.agentProfileId : undefined)
  if ((providerId === 'pi' || providerId === 'rotom') && !agentProfileId) {
    const agents = (await session.rpc('detectFast')).filter(agent =>
      (agent.id === providerId || agent.id.startsWith(`${providerId}:`)) && agent.agentProfileId && !agent.unavailableReason)
    if (agents.length !== 1) throw new DevCliError(`${providerId} needs an exact registered profile`, { code: 'provider_profile_ambiguous' })
    agentProfileId = agents[0].agentProfileId
  }
  return { providerId, ...(agentProfileId ? { agentProfileId } : {}),
    ...(model ? { model: typeof model === 'string' ? { id: model } : model } : {}),
    ...(effort !== undefined ? { effort } : {}), ...(permission ? { permissionMode: permission } : {}) }
}

/** @param {SendOptions} options @param {Awaited<ReturnType<typeof inputs>>} input @param {Intent} base @param {import('./chat-stream.mjs').SendJournal} journal @returns {Promise<SendReceipt>} */
async function dispatchRpc(options, input, base, journal) {
  const { repoRoot, id, convId, workspace, timeoutMs, signal } = options
  const { path } = journal
  let intent = base
  let reserved = false
  let armed = false
  try {
    return await withUiSession(repoRoot, id, async session => {
      /** @type {ConversationPage|undefined} */
      const page = convId ? await session.rpc('conversations.read', [convId]) : undefined
      const target = await targetFor(session, options, page)
      /** @type {Summary} */
      let summary = page?.summary
      if (!summary) {
        const cwd = workspaceOf(options, workspace)
        signal?.throwIfAborted()
        if (!await publish(path, base)) return recover(options, assertSameIntent(await readJson(path), base), journal)
        // A lost create reply is ambiguous. Keep the reservation even then: a retry must not create again.
        reserved = true
        summary = await session.rpc('conversations.create', [cwd], timeoutMs)
        if (typeof summary?.id !== 'string' || !summary.id) throw new Error('Conversation creation did not return an ID')
        intent = { ...base, conversationId: summary.id }
        writeAtomicJson(path, intent)
      }
      assertWritableTarget(summary.cwd)
      const preview = await session.rpc('conversations.preview', [summary.id, target])
      if (preview.continuation.kind === 'blocked') throw new DevCliError(preview.continuation.reason || 'Conversation continuation is blocked', {
        code: 'conversation_continuation_blocked', exitCode: EXIT_CONFLICT, details: { conversationId: summary.id, continuation: preview.continuation }
      })
      if (preview.conversationId !== summary.id || !preview.target?.continuationKey) throw new Error('Conversation preview did not identify the selected target')
      if (!reserved) {
        intent = { ...base, conversationId: summary.id }
        if (!await publish(path, intent)) return recover(options, assertSameIntent(await readJson(path), base), journal)
      }
      armed = true
      const request = { ...target, providerId: preview.target.providerId, agentProfileId: preview.target.agentProfileId,
        conversationId: summary.id, commandId: intent.commandId, expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey, prompt: input.prompt, attachments: input.images,
        selectedItems: preview.missingItems.map(item => item.ref) }
      const reply = await session.rpc('conversations.send', [request], timeoutMs)
      if (reply?.status === 'not_sent') return { conversationId: summary.id, commandId: intent.commandId, runId: null, sendStatus: 'not_sent',
        deliveryStatus: 'not_sent', reason: reply.reason, exitCode: EXIT_ERROR, proofChannel: rpcProof }
      if (reply?.status !== 'accepted' || !reply.runId) throw new Error('Invalid send receipt')
      return { conversationId: summary.id, commandId: intent.commandId, runId: reply.runId, sendStatus: 'accepted',
        deliveryStatus: null, proofChannel: rpcProof }
    }, timeoutMs, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    if (!armed) {
      if (reserved && !intent.conversationId) throw unresolved(options, intent, error.message)
      throw error
    }
    return recover(options, intent, journal, error.message)
  }
}

/** @param {SendOptions} options @param {Awaited<ReturnType<typeof inputs>>} input @param {Intent} intent @param {string} path @param {string} root @returns {Promise<SendReceipt>} */
async function dispatchUi(options, input, intent, path, root) {
  const { repoRoot, id, convId, workspace, provider, profile, permission, model, effort, timeoutMs = 10_000, signal } = options
  return withUiSession(repoRoot, id, async session => {
    const previous = convId ? await session.rpc('conversations.read', [convId]) : undefined
    const cwd = previous?.summary.cwd ?? workspaceOf(options, workspace)
    assertWritableTarget(cwd)
    const scope = { repoRoot, id, session, timeoutMs }
    const steps = []
    let target
    let modelValue
    try {
      steps.push(await uiSelectProject({ ...scope, cwd }))
      steps.push(await uiNewChat({ ...scope, cwd, convId }))
      if (provider || profile) {
        const selection = await uiSelectProvider({ ...scope, provider, profile })
        steps.push(selection)
        target = selection.state
      }
      if (model || effort !== undefined) {
        const selection = await uiSelectModel({ ...scope, model, effort })
        steps.push(selection)
        modelValue = selection.state.modelValue
      }
      if (permission) steps.push(await uiSelectPermission({ ...scope, cwd, permission }))
      if (input.images.length) steps.push(await attachValidatedImages(root, input.images, files => uiAttachImages({ ...scope, files })))
    } catch (error) {
      throw new DevCliError(`UI send was not dispatched: ${error.message}`, { code: 'ui_send_precondition', exitCode: error.exitCode,
        details: { steps, failedStep: error.details } })
    }
    const priorRunIds = new Set(previous?.turns.map(turn => turn.runId))
    if (!await publish(path, { ...intent, conversationId: convId ?? null })) throw unresolved(options, intent, 'UI command ID already used')
    const expectedText = input.prompt.replace(/\r\n?/g, '\n').trim()
    let sent
    try {
      sent = await uiSend({ ...scope, prompt: input.prompt, attachmentCount: input.images.length, convId: convId ?? null, workspace: cwd,
        selections: { agentId: target?.agentId, modelValue, effort, permissionMode: permission } })
    } catch (error) {
      throw new DevCliError(`UI send could not be verified; no RPC fallback was attempted: ${error.message}`, { code: 'ui_send_failed', exitCode: error.exitCode,
        details: { commandId: intent.commandId, conversationId: convId, steps, failedStep: error.details } })
    }
    steps.push(sent)
    const deadline = Date.now() + timeoutMs
    let conversationId = convId ?? sent.state.conversationId
    do {
      conversationId ??= await session.evaluate(`document.querySelector('#main-pane main.conversation-chat')?.dataset.conversationId ?? null`)
      if (conversationId) {
        /** @type {ConversationPage} */
        const page = await session.rpc('conversations.read', [conversationId], Math.max(1, deadline - Date.now()))
        const fresh = page.turns.filter(turn => turn.commandId && !priorRunIds.has(turn.runId))
        if (page.summary.id === conversationId && page.summary.cwd === cwd && fresh.length === 1) {
          const turn = fresh[0]
          const live = turn.history ? null : (await session.rpc('activeRuns', [], Math.max(1, deadline - Date.now())))
            .find(run => run.runId === turn.runId && run.conversationId === conversationId)
          if ((turn.history?.userText ?? live?.userText)?.trim() === expectedText) {
            const binding = page.bindings.find(item => item.id === turn.bindingId)
            if (target && (!binding || binding.providerId !== target.providerId || binding.agentProfileId !== target.agentProfileId ||
                turn.providerId !== target.providerId || (live?.providerId != null && live.providerId !== target.providerId) ||
                (live?.agentProfileId != null && live.agentProfileId !== target.agentProfileId))) {
              throw unresolved(options, { ...intent, conversationId }, 'New turn does not match the requested Provider/profile')
            }
            return { conversationId, commandId: turn.commandId, runId: turn.runId, sendStatus: turn.delivery.status === 'not_sent' ? 'not_sent' : 'accepted',
              deliveryStatus: turn.delivery.status, proofChannel: 'ui-pointer', steps,
              ...(turn.delivery.status === 'not_sent' ? { reason: turn.delivery.reason, exitCode: EXIT_ERROR } : {}) }
          }
        }
      }
      await delay(Math.max(0, Math.min(100, deadline - Date.now())), undefined, { signal })
    } while (Date.now() < deadline)
    throw unresolved(options, { ...intent, conversationId }, 'Pointer send has no unambiguous new conversation turn')
  }, timeoutMs, signal)
}

/** @param {Intent|null} existing @param {Intent} expected */
function assertSameIntent(existing, expected) {
  if (existing?.commandId !== expected.commandId || existing?.requestHash !== expected.requestHash || existing?.via !== expected.via) {
    throw new DevCliError('Command ID is already bound to another send intent', { code: 'send_intent_conflict', exitCode: EXIT_CONFLICT })
  }
  return existing
}

/** @param {SendOptions} options */
export async function chatSend(options) {
  const { repoRoot, id, prompt, convId, workspace, provider, profile, model, permission, effort, attach,
    via = 'rpc', wait = true, stream = false, timeoutMs, onEvent, signal, commandId = randomUUID() } = options
  if (via !== 'rpc' && via !== 'ui') throw new TypeError('Invalid send channel')
  if (typeof prompt !== 'string' || !/^[A-Za-z0-9_:-]{8,128}$/.test(commandId)) throw new TypeError('Invalid prompt or command ID')
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new TypeError('Invalid send timeout')
  const { paths } = uiRecord(options)
  const input = await inputs(prompt, attach)
  signal?.throwIfAborted()
  if (/^\s*\//.test(input.prompt)) throw new TypeError('Managed chat requires a plain text prompt, not a slash command')
  const requestHash = createHash('sha256').update(JSON.stringify([via, convId, workspace, provider, profile, model,
    effort, permission, input.prompt, input.images])).digest('hex')
  /** @type {Intent} */
  const intent = { commandId, conversationId: convId ?? null, requestHash, via, createdAt: new Date().toISOString() }
  onEvent?.({ type: 'send_intent', commandId, conversationId: intent.conversationId, via })
  const directory = join(paths.root, 'send-intents')
  assertWritableTarget(directory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, `${commandId}.json`)
  const receiptPath = join(directory, `${commandId}.receipt.json`)
  const journal = { path, receiptPath }
  /** @type {Intent|null} */
  const previous = await readJson(path)
  let receipt
  if (previous) {
    assertSameIntent(previous, intent)
    receipt = await recover(options, previous, journal)
  } else {
    receipt = await (via === 'rpc' ? dispatchRpc(options, input, intent, journal) : dispatchUi(options, input, intent, path, paths.root))
    assertSameIntent(await readJson(path), intent)
    await publish(receiptPath, receipt)
  }
  onEvent?.({ type: 'send_receipt', ...receipt })
  if (!wait || !receipt.runId || receipt.sendStatus === 'not_sent') return receipt
  const settled = await chatWait({ repoRoot, id, runId: receipt.runId, convId: receipt.conversationId ?? undefined, timeoutMs, stream, onEvent, signal })
  return { ...receipt, ...settled, proofChannel: receipt.proofChannel, settlementProofChannel: settled.proofChannel }
}
