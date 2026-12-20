import { existsSync, readFileSync } from 'node:fs'
import { observerPaths, readObserverLogs } from './observer.mjs'
import { DevCliError, EXIT_GUARDRAIL } from './protocol.mjs'
import { bounded, pointer, pressKey, typeText, uiProof, uiRecord, waitUi, withUiSession } from './ui.mjs'

/** @param {unknown} row */
const isLogRow = row => row !== null && typeof row === 'object' && !Array.isArray(row)

/** @param {string} dir @param {'console'|'exceptions'|'lifecycle'} kind @param {string} file */
function readLog(dir, kind, file) {
  try {
    const rows = readObserverLogs(dir, { kind, tail: Number.MAX_SAFE_INTEGER })
    const valid = rows.filter(isLogRow)
    return { rows: valid, invalid: rows.length - valid.length }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
    // A damaged complete record must not hide valid evidence from either segment.
    let invalid = 0
    const rows = [`${file}.1`, file].flatMap(path => {
      let raw
      try { raw = readFileSync(path, 'utf8') } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
      return raw.split('\n').slice(0, -1).filter(line => line.trim()).flatMap(line => {
        try {
          const row = JSON.parse(line)
          if (isLogRow(row)) return [row]
        } catch { /* Count malformed complete records along with invalid shapes. */ }
        invalid++
        return []
      })
    })
    return { rows, invalid }
  }
}

/** @param {UiSession} session */
export async function currentConsole(session) {
  const rows = []
  const unsubscribe = session.cdp.on(({ method, params }) => {
    if (method === 'Runtime.consoleAPICalled') {
      rows.push({ timestamp: params.timestamp, level: params.type, args: params.args, source: 'console' })
    } else if (method === 'Log.entryAdded') {
      rows.push({ ...params.entry, source: 'console' })
    } else if (method === 'Runtime.exceptionThrown') {
      rows.push({ timestamp: params.timestamp, level: 'error', exceptionDetails: params.exceptionDetails, source: 'exceptions' })
    }
  })
  try {
    await Promise.all([session.cdp.send('Runtime.enable'), session.cdp.send('Log.enable')])
    return rows
  } finally { unsubscribe() }
}

/** @param {string} root @param {() => Promise<any[]>} fallback @param {number} tail @param {string} [level] */
export async function consoleData(root, fallback, tail, level) {
  if (!Number.isSafeInteger(tail) || tail < 0) throw new TypeError('Invalid console tail')
  const { dir, ...paths } = observerPaths(root)
  const kinds = /** @type {const} */ (['console', 'exceptions', 'lifecycle'])
  const rotated = () => kinds.some(kind => existsSync(`${paths[kind]}.1`))
  const rotatedBefore = rotated()
  const observer = rotatedBefore || kinds.some(kind => existsSync(paths[kind]))
  const [consoleLog, exceptions, lifecycle] = kinds.map(kind => readLog(dir, kind, paths[kind]))
  const rows = observer ? [...consoleLog.rows.map(row => ({ ...row, source: 'console' })),
    ...exceptions.rows.map(row => ({ ...row, source: 'exceptions' }))] : await fallback()
  const gaps = lifecycle.rows.filter(row => /gap|disconnect/.test(String(row.kind ?? row.event ?? row.type ?? '')))
  const normalize = value => value === 'warning' ? 'warn' : value
  const filtered = rows.filter(row => !level || normalize(row.source === 'exceptions' ? 'error' : row.level ?? row.type ?? row.params?.type) === normalize(level))
  const timestamp = row => {
    const value = row.ts ?? row.timestamp ?? row.at ?? row.params?.timestamp
    return (typeof value === 'string' ? Date.parse(value) : Number(value)) || 0
  }
  filtered.sort((a, b) => timestamp(a) - timestamp(b))
  return { coverage: observer ? 'observer' : 'current_connection_only', count: filtered.length,
    entries: tail ? filtered.slice(-tail) : [], gaps, invalidLines: consoleLog.invalid + exceptions.invalid + lifecycle.invalid,
    retainedWindowOnly: rotatedBefore || rotated() }
}

/** @param {UiOptions & {tail?: number, level?: string}} options */
export async function uiConsole({ repoRoot, id, tail = 50, level }) {
  const logs = await consoleData(uiRecord({ repoRoot, id }).paths.root,
    () => withUiSession(repoRoot, id, currentConsole), tail, level)
  return { action: 'console', proofChannel: uiProof, ok: true, ...logs }
}

/** @typedef {import('./ui.mjs').UiOptions} UiOptions */
/** @typedef {import('./ui.mjs').UiSession} UiSession */
/** @typedef {{id: string, providerId?: string}} ModelRef */

const composer = '#main-pane .runtime-composer'
const input = `${composer} textarea[aria-label="描述任务"]`
const projectHead = '.sidebar .sb-proj-head[data-project-path]'
const currentConversation = `document.querySelector('#main-pane main.conversation-chat')?.dataset.conversationId ?? null`
const projectSelector = cwd => `${projectHead}[data-project-path=${JSON.stringify(cwd)}]`
const projectNew = cwd => `.sidebar .sb-proj-row:has(> ${projectSelector(cwd).replace('.sidebar ', '')}) .sb-proj-new`
const node = selector => `document.querySelector(${JSON.stringify(selector)})`

/** @template T @param {UiOptions & {session?: UiSession}} options @param {(session: UiSession) => Promise<T>} fn */
function inSession({ repoRoot, id, session }, fn) {
  return session ? fn(session) : withUiSession(repoRoot, id, fn)
}

/** @template T @param {string} action @param {unknown} target @param {() => Promise<T>} perform */
async function step(action, target, perform) {
  try {
    const state = await perform()
    return { action, proofChannel: uiProof, target, ok: true, state }
  } catch (error) {
    throw new DevCliError(`${action}: ${error.message}`, { code: 'ui_action_failed', exitCode: error.exitCode,
      details: { action, proofChannel: uiProof, target, ok: false, state: error.details ?? { reason: error.message } } })
  }
}

/** @param {UiSession} session @param {string} selector @param {number} [timeoutMs] */
const click = (session, selector, timeoutMs) => pointer(session, { selector, timeoutMs }, 'click')

/** Open a project's draft via its plus button; its heading only toggles the list. @param {UiOptions & {cwd: string, session?: UiSession}} options */
export function uiSelectProject(options) {
  const { cwd, timeoutMs } = options
  return inSession(options, session => step('select-project', cwd, async () => {
    const selected = `${projectSelector(cwd)}.on`
    const selectedBefore = await session.evaluate(`Boolean(${node(selected)})`)
    if (!selectedBefore) await pointer(session, { selector: projectSelector(cwd), timeoutMs }, 'hover')
    const pointerStep = selectedBefore ? null : await click(session, projectNew(cwd), timeoutMs)
    await waitUi(session, `Boolean(${node(selected)} && ${node(input)})`, timeoutMs)
    return { cwd, alreadySelected: selectedBefore, pointer: pointerStep?.target ?? null }
  }))
}

/** @param {UiOptions & {cwd?: string, convId?: string, conversationId?: string, session?: UiSession}} options */
export function uiNewChat(options) {
  const { cwd, timeoutMs, convId = options.conversationId } = options
  return inSession(options, session => step(convId ? 'select-chat' : 'new-chat', convId ?? cwd ?? 'current project', async () => {
    if (convId) {
      const selector = `.sidebar button.sb-sess[data-conversation-id=${JSON.stringify(convId)}]`
      if (await session.evaluate(currentConversation) === convId) return { conversationId: convId, alreadySelected: true }
      const collapsed = cwd && `${projectSelector(cwd)}[aria-expanded="false"]`
      if (collapsed && await session.evaluate(`!${node(selector)} && Boolean(${node(collapsed)})`)) await click(session, collapsed, timeoutMs)
      const pointerStep = await click(session, selector, timeoutMs)
      await waitUi(session, `(${currentConversation}) === ${JSON.stringify(convId)} && Boolean(${node(input)})`, timeoutMs)
      return { conversationId: convId, pointer: pointerStep.target }
    }
    if (cwd) await pointer(session, { selector: projectSelector(cwd), timeoutMs }, 'hover')
    const pointerStep = await click(session, cwd ? projectNew(cwd) : '.sidebar button.sb-new', timeoutMs)
    await waitUi(session, `(${currentConversation}) === null && Boolean(${node(input)})${cwd ? ` && Boolean(${node(`${projectSelector(cwd)}.on`)})` : ''}`, timeoutMs)
    return { conversationId: null, cwd, pointer: pointerStep.target }
  }))
}

/** @param {UiOptions & {provider: string, profile?: string, session?: UiSession}} options */
export function uiSelectProvider(options) {
  const { provider, profile, timeoutMs } = options
  return inSession(options, session => step('select-provider', { provider, profile }, async () => {
    const trigger = `${composer} button.clibtn[data-agent-id]`
    let agentId = provider
    if (provider === 'pi' || profile) {
      const agents = await session.rpc('detectFast')
      const candidates = agents.filter(agent => (agent.id === provider || agent.id.startsWith(`${provider}:`)) &&
        (profile ? agent.agentProfileId === profile || agent.id === profile : agent.agentProfileId))
      const current = await session.evaluate(`${node(trigger)}?.dataset.agentId`)
      const selected = candidates.find(agent => agent.id === current)
      if (!selected && candidates.length !== 1) throw new DevCliError('Provider profile is missing or ambiguous; specify an exact registered profile', {
        code: 'provider_profile_ambiguous', exitCode: EXIT_GUARDRAIL,
        details: { candidates: candidates.map(({ id, agentProfileId }) => ({ id, agentProfileId })) }
      })
      agentId = (selected ?? candidates[0]).id
    }
    const selectedExpr = `${node(trigger)}?.dataset.agentId === ${JSON.stringify(agentId)}`
    if (await session.evaluate(selectedExpr)) return { agentId, alreadySelected: true }
    if (!await session.evaluate(`${node(trigger)}?.getAttribute('aria-expanded') === 'true'`)) await click(session, trigger, timeoutMs)
    const pointerStep = await click(session, `.climenu button[role="option"][data-agent-id=${JSON.stringify(agentId)}]`, timeoutMs)
    await waitUi(session, selectedExpr, timeoutMs)
    return { agentId, pointer: pointerStep.target }
  }))
}

/** @param {UiSession} session @param {string} selector @param {string} value @param {number} [timeoutMs] */
async function chooseNativeSelect(session, selector, value, timeoutMs) {
  const index = await waitUi(session, `(() => {
    const select = ${node(selector)};
    if (!select) return null;
    if (select.value === ${JSON.stringify(value)}) return { current: true };
    const options = [...select.options].filter(option => !option.disabled && !option.parentElement.disabled);
    const index = options.findIndex(option => option.value === ${JSON.stringify(value)});
    return index < 0 ? null : { index };
  })()`, timeoutMs)
  if (index.current) return
  await pointer(session, { selector, timeoutMs }, 'focus')
  await pressKey(session, 'Home')
  for (let move = 0; move < index.index; move++) await pressKey(session, 'ArrowDown')
  await pressKey(session, 'Enter')
  await waitUi(session, `${node(selector)}?.value === ${JSON.stringify(value)}`, timeoutMs)
}

/** @param {UiOptions & {model?: string | ModelRef, effort?: string, session?: UiSession}} options */
export function uiSelectModel(options) {
  const { model, effort, timeoutMs } = options
  return inSession(options, session => step('select-model', { model, effort }, async () => {
    if (!model && effort === undefined) throw new TypeError('Model or effort is required')
    const trigger = `${composer} .model-effort-trigger`
    const open = `${node(trigger)}?.getAttribute('aria-expanded') === 'true'`
    const summary = `${composer} .model-effort-popover:not([inert])`
    if (!await session.evaluate(open)) await click(session, trigger, timeoutMs)
    let modelValue = null
    if (model) {
      const list = `${summary} .model-effort-list [role="option"][data-option-value]`
      if (!await session.evaluate(`Boolean(${node(list)})`)) await click(session, `${summary} .model-effort-current`, timeoutMs)
      const selection = await waitUi(session, `(() => {
        const needle = ${JSON.stringify(typeof model === 'string' ? { id: model } : model)};
        const options = [...document.querySelectorAll(${JSON.stringify(list)})].filter(option => {
          if (!option.dataset.optionValue || option.disabled) return false;
          const [providerId, id] = JSON.parse(option.dataset.optionValue);
          return id === needle.id && (needle.providerId === undefined || providerId === needle.providerId);
        });
        return options.length ? options.map(option => ({ value: option.dataset.optionValue, selected: option.getAttribute('aria-selected') === 'true' })) : null;
      })()`, timeoutMs)
      if (selection.length !== 1) throw new Error('Model ID is ambiguous; use a provider-qualified model')
      modelValue = selection[0].value
      if (!selection[0].selected) await click(session, `${list}[data-option-value=${JSON.stringify(modelValue)}]`, timeoutMs)
      // Reopen the list to verify the exact model key, not a potentially duplicated label.
      if (!await session.evaluate(open)) await click(session, trigger, timeoutMs)
      if (!await session.evaluate(`Boolean(${node(list)})`)) await click(session, `${summary} .model-effort-current`, timeoutMs)
      await waitUi(session, `${node(`${list}[data-option-value=${JSON.stringify(modelValue)}]`)}?.getAttribute('aria-selected') === 'true'`, timeoutMs)
      await pressKey(session, 'Escape')
      await waitUi(session, `!${node(summary)} && !${node(`${composer} .model-effort-popover`)}`, timeoutMs)
    }
    if (effort !== undefined) {
      if (!await session.evaluate(open)) await click(session, trigger, timeoutMs)
      await chooseNativeSelect(session, `${summary} select.model-effort-current-effort`, effort, timeoutMs)
      await pressKey(session, 'Escape')
    }
    return { modelValue, effort }
  }))
}

const draftImageCount = `document.querySelectorAll(${JSON.stringify(`${composer} .draft-attachments .draft-attachment`)}).length`

/** @param {UiOptions & {prompt?: string, text?: string, attachmentCount?: number, convId?: string|null, workspace?: string, session?: UiSession}} options */
export function uiSend(options) {
  const { prompt = options.text, attachmentCount, convId, workspace, timeoutMs } = options
  return inSession(options, session => step('send', 'main composer', async () => {
    if (typeof prompt !== 'string') throw new TypeError('A prompt is required')
    const matchesDraft = convId === undefined ? 'true' : convId === null
      ? `(${currentConversation}) === null && Boolean(el?.closest(${JSON.stringify(`${composer}[data-centered="true"]`)})) && Boolean(${node(`${projectSelector(workspace)}.on`)})`
      : `(${currentConversation}) === ${JSON.stringify(convId)} && el?.closest('main.conversation-chat')?.dataset.conversationId === ${JSON.stringify(convId)}`
    if (!await session.evaluate(`(() => { const el = ${node(input)}; return Boolean(${matchesDraft}); })()`, timeoutMs)) {
      throw new Error('Active conversation or workspace changed; no message was sent')
    }
    if (attachmentCount !== undefined && await session.evaluate(draftImageCount) !== attachmentCount) {
      throw new Error('Composer attachments do not match the send request; draft left intact')
    }
    const before = await session.evaluate(currentConversation)
    await typeText(session, { selector: input, text: prompt, clear: true, timeoutMs })
    const expectedValue = `${node(input)}?.value === ${JSON.stringify(prompt.replace(/\r\n?/g, '\n'))}`
    await waitUi(session, expectedValue, timeoutMs)
    const selector = `${composer} button.send:not(.is-stop):not(.is-queue)`
    const pressed = await pointer(session, { selector, timeoutMs,
      clickGuard: `(el) => Boolean(el?.isConnected && el.matches(${JSON.stringify(`${selector}:enabled`)}) && !el.closest('[inert]') && (${matchesDraft}) && ${expectedValue}${attachmentCount === undefined ? '' : ` && (${draftImageCount}) === ${attachmentCount}`})`
    }, 'click')
    const state = await waitUi(session, `(() => {
      const conversationId = ${currentConversation};
      const field = ${node(input)};
      return field && field.value === '' && (${draftImageCount}) === 0 ? { conversationId, composerCleared: true } : null;
    })()`, timeoutMs)
    return { ...state, previousConversationId: before, pointer: pressed.target }
  }))
}

/** @param {UiOptions & {choice?: string, answer?: string, questionId?: string, session?: UiSession}} options */
export function uiAnswer(options) {
  const { choice = options.answer, questionId, timeoutMs } = options
  return inSession(options, session => step('answer', { choice, questionId }, async () => {
    if (typeof choice !== 'string' || !choice.trim()) throw new TypeError('An answer is required')
    const scope = '#main-pane .question-inline-form'
    const live = (await session.rpc('activeRuns')).filter(run => run.conversationId && run.pendingQuestions?.length)
    const convId = await session.evaluate(currentConversation)
    const pending = live.filter(run => run.conversationId === convId).flatMap(run => run.pendingQuestions)
    const request = pending[0]
    if (!request || (questionId && request.questionId !== questionId) || request.questions.length !== 1) {
      throw new Error('The requested single question is not the currently displayed question')
    }
    const field = `${scope} .question-field`
    await waitUi(session, `document.querySelectorAll(${JSON.stringify(field)}).length === 1`, timeoutMs)
    const question = request.questions[0]
    const optionIndex = question.options.findIndex(option => option.label === choice || option.answerValue === choice)
    if (await session.evaluate(`Boolean(${node(`${field} select`)})`)) {
      if (optionIndex < 0 && question.allowCustomAnswer === false) throw new Error('This question does not accept a custom answer')
      await chooseNativeSelect(session, `${field} select`, optionIndex < 0 ? 'custom' : String(optionIndex), timeoutMs)
      if (optionIndex < 0) await typeText(session, { selector: `${field} .question-other-input`, text: choice, clear: true, timeoutMs })
    } else if (await session.evaluate(`Boolean(${node(`${field} .question-free-text-input`)})`)) {
      await typeText(session, { selector: `${field} .question-free-text-input`, text: choice, clear: true, timeoutMs })
    } else {
      if (optionIndex < 0) throw new Error('Answer must match an option exactly')
      const selector = `${field} .question-option:not(.question-other)`
      await pointer(session, { selector, index: optionIndex, timeoutMs }, 'click')
    }
    const pressed = await click(session, `${scope} button.question-submit`, timeoutMs)
    const deadline = Date.now() + (timeoutMs ?? 10_000)
    const value = JSON.stringify(request.questionId)
    await waitUi(session, `(async () => !(await window.scry.activeRuns()).some(run => run.pendingQuestions?.some(question => question.questionId === ${value})))()`, Math.max(1, deadline - Date.now()))
    return { questionId: request.questionId, runId: request.runId, answered: true, pointer: pressed.target }
  }))
}

/** @param {UiOptions & {cwd: string, permission: string, session?: UiSession}} options */
export function uiSelectPermission(options) {
  const { cwd, permission, timeoutMs } = options
  return inSession(options, session => step('select-permission', permission, async () => {
    const agentId = await waitUi(session, `${node(`${composer} .clibtn`)}?.dataset.agentId`, timeoutMs)
    const agents = await session.rpc('detectFast')
    const agent = agents.find(item => item.id === agentId)
    const catalog = await session.rpc('runControls', [{ cwd, providerId: agentId.split(':')[0], agentProfileId: agent?.agentProfileId }])
    const label = catalog?.data?.permissions?.find(item => item.id === permission)?.label
    if (!label) throw new Error('Requested permission is not in the current Provider catalog')
    const trigger = `${composer} button.permission-mode-trigger`
    const active = `${node(`${trigger} .rc-value`)}?.textContent?.trim() === ${JSON.stringify(label)}`
    if (await session.evaluate(active)) return { permission, alreadySelected: true }
    if (!await session.evaluate(`${node(trigger)}?.getAttribute('aria-expanded') === 'true'`)) await click(session, trigger, timeoutMs)
    const list = `${composer} .permission-mode-popover:not([inert]) button.permission-mode-option`
    const exact = await waitUi(session, `(() => {
      const options = [...document.querySelectorAll(${JSON.stringify(list)})];
      const matches = options.map((option, index) => ({ index, label: option.querySelector('.permission-mode-label')?.textContent?.trim() }))
        .filter(option => option.label === ${JSON.stringify(label)});
      return matches.length ? matches : null;
    })()`, timeoutMs)
    if (exact.length !== 1) throw new Error('Permission option is ambiguous')
    const pressed = await pointer(session, { selector: list, index: exact[0].index, timeoutMs }, 'click')
    await waitUi(session, active, timeoutMs)
    return { permission, pointer: pressed.target }
  }))
}

/** Choose files from the real composer menu; CDP supplies paths to Chromium's native chooser. @param {UiOptions & {files: string[], session?: UiSession}} options */
export function uiAttachImages(options) {
  const { files, timeoutMs = 10_000 } = options
  return inSession(options, session => step('attach-images', { count: files.length }, async () => {
    const { cdp } = session
    const before = await session.evaluate(draftImageCount)
    if (before !== 0) throw new Error('Composer already has attachments; draft left intact')
    await cdp.send('Page.enable')
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true })
    let dispose = () => {}
    try {
      const chooser = new Promise(resolve => {
        dispose = cdp.on(({ method, params }) => { if (method === 'Page.fileChooserOpened') resolve(params) })
      })
      await click(session, `${composer} button.composer-plus-trigger`, timeoutMs)
      const pressed = await pointer(session, { selector: '.composer-plus-menu [role="menuitem"]', text: '选择图片…', timeoutMs }, 'click')
      const opened = await bounded(chooser, timeoutMs, 'Composer file chooser')
      const backendNodeId = opened?.backendNodeId
      if (!Number.isInteger(backendNodeId)) throw new Error('Composer file chooser did not identify its file input')
      const { node: field } = await cdp.send('DOM.describeNode', { backendNodeId })
      if (field.nodeName !== 'INPUT' || !field.attributes?.includes('composer-file-input')) throw new Error('File chooser belongs to an unexpected input')
      await cdp.send('DOM.setFileInputFiles', { backendNodeId, files })
      const count = await waitUi(session, `(${draftImageCount}) === ${files.length} && (${draftImageCount})`, timeoutMs)
      return { count, pointer: pressed.target, fileSelectionProofChannel: 'cdp-file-input' }
    } finally {
      dispose()
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    }
  }))
}
