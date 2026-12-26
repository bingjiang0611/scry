import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadInstance } from './registry.mjs'
import { chatAnswer, chatControls, chatDelete, chatRead, chatRewind, chatSend, chatSteer, chatWait } from './chat.mjs'
import { parseUiKey, uiAnswer, uiClick, uiConsole, uiKey, uiRpc, uiSend, uiSnapshot } from './ui.mjs'

vi.mock('./registry.mjs', async importOriginal => ({ ...await importOriginal<typeof import('./registry.mjs')>(), loadInstance: vi.fn() }))

const repoRoot = '/tmp/ui-chat-test-repo'
const url = pathToFileURL(join(repoRoot, 'out/renderer/index.html')).href
const options = { repoRoot, id: 'instance' }
const convId = 'conversation-1'
const runId = 'run-1'
const commandId = 'test-command-1'
const target = { providerId: 'codex', continuationKey: 'provider/model' }
const summary = { id: convId, cwd: '/tmp/isolated-workspace', revision: 1, turnCount: 1, lastTurn: { runId } }
const request = { ...options, convId, provider: 'codex', commandId, prompt: 'Hello', timeoutMs: 1_200 }
const pending = { status: 'pending' }
const accepted = { status: 'accepted', nativeSessionId: 'native-1' }
const traceDelta = { kind: 'model', stage: 'text_delta', id: 't1', runId, messageId: 'm1', text: 'Hello' }

function page(delivery: Record<string, unknown>, overrides = {}) {
  return { summary, bindings: [{ id: 'binding', providerId: 'codex' }],
    turns: [{ ordinal: 1, runId, bindingId: 'binding', providerId: 'codex', commandId, delivery, ...overrides }] }
}

let root: string
let sockets: WireSocket[]
let requests: { method: string; params: Record<string, unknown> }[]
let rpc: ReturnType<typeof vi.fn<(method: string, ...args: unknown[]) => unknown>>
let dom: (expression: string) => unknown
let consoleEvents: { method: string; params: object }[]
let inputWire: (socket: WireSocket, method: string, params: Record<string, unknown>) => unknown

/** Exercise the real WebSocket messages and Runtime.evaluate/RPC boundary without Electron or a provider. */
class WireSocket {
  readyState = 0
  onmessage?: (message: { data: string }) => void
  onopen?: () => void
  onclose?: () => void
  closed = false

  constructor(readonly address: string) {
    sockets.push(this)
    queueMicrotask(() => { if (!this.closed) { this.readyState = 1; this.onopen?.() } })
  }

  send(data: string) {
    const { id, method, params } = JSON.parse(data)
    requests.push({ method, params })
    void Promise.resolve().then(async () => {
      if (method === 'Runtime.enable') for (const event of consoleEvents) this.emit(event)
      if (method !== 'Runtime.evaluate') return inputWire(this, method, params) ?? {}
      const expr: string = params.expression
      if (expr.startsWith('({ title: document.title')) return { result: { value: { title: 'Scry', url, preload: true } } }
      const path = expr.match(/const path = (\[[^\n]+\]);/)
      const args = expr.match(/Reflect\.apply\(receiver\[key\], receiver, (\[.*\])\);/)
      const value = path && args ? await rpc(JSON.parse(path[1]).join('.'), ...JSON.parse(args[1])) : dom(expr)
      return { result: { value } }
    }).then(result => this.emit({ id, result }), error => this.emit({ id, error: { message: error.message } }))
  }

  emit(payload: unknown) { if (!this.closed) this.onmessage?.({ data: JSON.stringify(payload) }) }
  close() { this.closed = true; this.readyState = 3; this.onclose?.() }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scry-w1b-test-'))
  sockets = []
  requests = []
  consoleEvents = []
  dom = () => null
  inputWire = () => undefined
  vi.mocked(loadInstance).mockReturnValue({ id: options.id, state: 'ready', repoRoot, paths: { root, workspace: summary.cwd }, cdp: { port: 12345 } })
  vi.stubGlobal('WebSocket', WireSocket)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [{ id: 'page-1', type: 'page', title: 'Scry', url,
    webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/page-1' }] })))
  rpc = vi.fn((method: string) => {
    if (method === 'activeRuns') return []
    if (method === 'conversations.read') return page(pending)
    if (method === 'conversations.preview') return { conversationId: convId, revision: 1, target, continuation: { kind: 'fresh' }, missingItems: [] }
    if (method === 'conversations.send') return { status: 'accepted', runId }
    throw new Error(`Unexpected RPC: ${method}`)
  })
})

afterEach(() => {
  for (const socket of sockets) expect(socket.closed).toBe(true)
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const methods = () => rpc.mock.calls.map(([method]) => method)

const question = { runId, questionId: 'question-1', questions: [{ question: 'Proceed?', options: [{ label: 'Allow', answerValue: 'yes' }] }] }
const answerOptions = { ...options, questionId: question.questionId, choice: 'Allow', timeoutMs: 100 }
const intervention = {
  id: 'answer-1', runId, kind: 'human', stage: 'intervention',
  intervention: { request: question, resolution: 'answered',
    response: { runId, questionId: question.questionId, behavior: 'answered', answers: { 'Proceed?': 'yes' } } }
}

/** Drive the CLI's CDP boundary; execute the real guard against a small DOM/event fixture. */
function composerFixture() {
  const renderer = {
    conversation: convId as string | null, workspace: summary.cwd, sent: [] as string[], beforeRead: () => {}, onFileInput: (_files: string[]) => {},
    agentId: 'codex', binding: { id: 'binding', providerId: 'codex' } as { id: string, providerId: string, agentProfileId?: string },
    displayed: structuredClone(question), submitted: 0, picked: 0,
    onSendPointer: (_event: unknown) => {}, beforeSubmit: () => {}, loseCleanup: false, loseClick: false
  }
  const listeners = new Set<(event: object) => void>()
  const window = {
    addEventListener: (_type: string, listener: (event: object) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: object) => void) => listeners.delete(listener)
  }
  const main = () => renderer.conversation ? { dataset: { conversationId: renderer.conversation } } : null
  const closest = (selector: string) => selector === 'main.conversation-chat' ? main()
    : selector.includes('[data-centered=') && renderer.conversation === null ? {} : null
  let scope = ''
  const form = {
    isConnected: true, closest: (selector: string) => selector === '.transcript-turn' ? { dataset: { runId } } : closest(selector),
    setAttribute(name: string) { scope = `.question-inline-form[${name}]` },
    removeAttribute() { scope = '' }, querySelectorAll: () => [{}]
  }
  const current = { memoizedProps: { get request() { return renderer.displayed } }, child: { stateNode: form } }
  Object.assign(form, { __reactFiber$fixture: { stateNode: { current } } })
  const button = {
    isConnected: true, matches: (selector: string) => selector.endsWith(':enabled'),
    closest: (selector: string) => selector === scope ? form : closest(selector), removeAttribute: () => {}
  }
  const field = { value: '', closest }
  let attachments = 0
  let target: 'input' | 'send' | 'menu' | 'plus' | 'option' | 'submit'
  const document = {
    querySelector: (selector: string) => /sb-proj-head/.test(selector) ? (selector.includes(JSON.stringify(renderer.workspace)) ? {} : null)
      : selector.endsWith('main.conversation-chat') ? main() : selector.includes('textarea') ? field
        : selector.includes('button.clibtn') ? { dataset: { agentId: renderer.agentId } }
          : selector.startsWith('[data-scry-dev-') ? button : selector === scope ? form : null,
    querySelectorAll: (selector: string) => selector.includes('.draft-attachment') ? Array(attachments).fill({})
      : selector.startsWith('[data-scry-dev-') ? [button] : selector === '#main-pane .question-inline-form' ? [form] : []
  }
  const timers = new Map<() => void, number>()
  const schedule = (fn: () => void, ms: number) => { timers.set(fn, ms); return fn }
  const evaluate = (expr: string) => new Function('window', 'document', 'setTimeout', 'clearTimeout', `return (${expr})`)(
    window, document, schedule, (fn: () => void) => timers.delete(fn))
  const base = rpc.getMockImplementation()!
  rpc.mockImplementation((method, ...args) => {
    if (method === 'detectFast') return [
      { id: 'pi:work', agentProfileId: 'work' },
      { id: 'pi:rotom', agentProfileId: 'pi:rotom' },
      { id: 'rotom:default', agentProfileId: 'rotom:default' }
    ]
    if (method === 'conversations.read') {
      renderer.beforeRead()
      const userText = renderer.sent.at(-1)
      return userText === undefined ? { ...page(pending), turns: [] }
        : { ...page(accepted, { providerId: renderer.binding.providerId, history: { userText, items: [] } }), bindings: [renderer.binding] }
    }
    return base(method, ...args)
  })
  dom = expr => {
    if (expr.includes('el.setAttribute(')) {
      const selector = expr.match(/\)\(("(?:\\.|[^"\\])*"), (?:null|"(?:\\.|[^"\\])*"), \d+\);/)?.[1] ?? '""'
      target = selector.includes('question-submit') ? 'submit' : selector.includes('question-option') ? 'option'
        : selector.includes('button.send') ? 'send' : selector.includes('textarea') ? 'input' : selector.includes('menuitem') ? 'menu' : 'plus'
      return { tag: target === 'input' ? 'TEXTAREA' : 'BUTTON' }
    }
    if (expr.includes('Pointer geometry did not settle')) return { x: 40, y: 70 }
    if (expr.includes('receipt: window.__nativeUiPointerReceipt')) return { receipt: { trusted: true, targetMatched: true }, focused: target === 'input' }
    if (renderer.loseCleanup && expr.includes('removeAttribute(') && expr.includes('guard?.remove')) throw new Error('CDP cleanup lost')
    return evaluate(expr)
  }
  inputWire = (socket, method, params) => {
    if (method === 'Input.insertText') field.value = String(params.text).replace(/\r\n?/g, '\n')
    if (method === 'DOM.describeNode') return { node: { nodeName: 'INPUT', attributes: ['class', 'composer-file-input'] } }
    if (method === 'DOM.setFileInputFiles') {
      const files = params.files as string[]
      renderer.onFileInput(files)
      attachments = files.length
    }
    if (method !== 'Input.dispatchMouseEvent') return
    if (target === 'send') renderer.onSendPointer(params.type)
    if (target === 'submit' && params.type === 'mousePressed') renderer.beforeSubmit()
    if (params.type !== 'mouseReleased') return
    if (target === 'menu') socket.emit({ method: 'Page.fileChooserOpened', params: { backendNodeId: 42 } })
    if (target === 'send' || target === 'option' || target === 'submit') {
      if (renderer.loseClick) throw new Error('CDP mouse release lost')
      let blocked = false
      const event = { isTrusted: true, composedPath: () => [button], preventDefault() { blocked = true }, stopImmediatePropagation() { blocked = true } }
      for (const listener of listeners) listener(event)
      if (blocked) return
      if (target === 'option') renderer.picked++
      else if (target === 'submit') renderer.submitted++
      else { renderer.sent.push(field.value); field.value = ''; attachments = 0 }
    }
  }
  return Object.assign(renderer, { listeners, timers })
}

function questionFixture(outcome: 'live' | 'history' | 'cancelled' | 'provider_cancelled' | 'missing' | 'stale' = 'missing') {
  const renderer = composerFixture()
  const live = { runId, conversationId: convId, done: false, pendingQuestions: [question], items: outcome === 'stale' ? [intervention] : [] }
  rpc.mockImplementation(method => {
    if (method === 'activeRuns') {
      if (!renderer.submitted) return [live]
      return outcome === 'live' ? [{ ...live, pendingQuestions: [], items: [intervention] }] : []
    }
    if (method === 'conversations.read') {
      const delivery = outcome === 'cancelled' ? { ...accepted, outcome: 'cancelled' } : accepted
      const items = outcome === 'missing' || outcome === 'live' ? [] : outcome === 'provider_cancelled'
        ? [{ ...intervention, intervention: { request: question, resolution: outcome } }] : [intervention]
      return page(delivery, { history: { items } })
    }
    throw new Error(`Unexpected RPC: ${method}`)
  })
  return renderer
}

describe('CDP/UI', () => {
  it('uses CDP masks for platform primary, explicit Ctrl, Shift and Alt; paste is only dispatched on keydown', async () => {
    expect(parseUiKey('Cmd+R', 'darwin')).toEqual({ key: 'r', code: 'KeyR', windowsVirtualKeyCode: 82, modifiers: 4 })
    expect(parseUiKey('Cmd+R', 'linux').modifiers).toBe(2)
    expect(parseUiKey('Ctrl+R', 'darwin').modifiers).toBe(2)
    expect(parseUiKey('Shift+Alt+Tab', 'linux')).toMatchObject({ key: 'Tab', modifiers: 9 })
    expect(parseUiKey('Enter', 'darwin')).toMatchObject({ key: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 })
    expect(parseUiKey('Escape', 'linux')).toMatchObject({ key: 'Escape', windowsVirtualKeyCode: 27 })
    expect(() => parseUiKey('Cmd+Ctrl+V', 'linux')).toThrow('Invalid key combo')
    const pressed = await uiKey({ ...options, combo: 'Cmd+V' })
    expect(pressed).toMatchObject({ proofChannel: 'ui-pointer', commands: ['paste'] })
    expect(requests.filter(item => item.method === 'Input.dispatchKeyEvent').map(item => item.params)).toEqual([
      { type: 'rawKeyDown', ...parseUiKey('Cmd+V') },
      { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: process.platform === 'darwin' ? 4 : 2 }
    ])
  })

  it('reads console and exceptions across renderer connections with explicit observer gaps', async () => {
    const directory = join(root, 'obs')
    mkdirSync(directory)
    writeFileSync(join(directory, 'console.jsonl'), '{"ts":"2026-11-01T00:00:02Z","level":"error","text":"startup error"}\n{"level":"log"}\n')
    writeFileSync(join(directory, 'exceptions.jsonl'), '{bad record}\n{"ts":"2026-11-01T00:00:03Z","message":"crash"}\n{')
    writeFileSync(join(directory, 'lifecycle.jsonl'), '{"event":"gap","startedAt":"a","resumedAt":"b"}\n')
    const output = await uiConsole({ ...options, level: 'error', tail: 1 })
    expect(output).toMatchObject({ coverage: 'observer', count: 2, invalidLines: 1,
      gaps: [{ event: 'gap', startedAt: 'a', resumedAt: 'b' }], entries: [{ message: 'crash', source: 'exceptions' }] })
    expect(sockets).toHaveLength(0)
  })

  it('includes retained errors and gaps after a rotation in both console and snapshot', async () => {
    const directory = join(root, 'obs')
    mkdirSync(directory)
    for (const [index, [name, row]] of Object.entries({
      console: { level: 'error', text: 'before rotation' },
      exceptions: { level: 'error', message: 'old exception' },
      lifecycle: { event: 'gap', startedAt: 'a', resumedAt: 'b' }
    }).entries()) {
      const path = join(directory, `${name}.jsonl`)
      writeFileSync(path, JSON.stringify({ ...row, generation: 1, seq: index + 1 }) + '\n')
      renameSync(path, `${path}.1`)
      const current = name === 'exceptions' ? { level: 'error', message: 'current exception' } : { level: 'log' }
      writeFileSync(path, JSON.stringify({ ...current, generation: 1, seq: index + 4 }) + '\n')
    }
    const gaps = [{ event: 'gap', startedAt: 'a', resumedAt: 'b' }]
    await expect(uiConsole({ ...options, level: 'error' })).resolves.toMatchObject({ coverage: 'observer', count: 3, retainedWindowOnly: true,
      gaps, entries: [{ text: 'before rotation', source: 'console' }, { message: 'old exception', source: 'exceptions' }, { message: 'current exception', source: 'exceptions' }] })
    dom = expr => expr.includes('Snapshot scope not found') ? { text: 'Renderer snapshot' } : null
    await expect(uiSnapshot(options)).resolves.toMatchObject({ consoleCoverage: 'observer', consoleErrors: 3, consoleGaps: gaps,
      retainedWindowOnly: true, text: 'Renderer snapshot' })
  })

  it('marks the current-connection fallback when no observer exists', async () => {
    consoleEvents = [{ method: 'Runtime.consoleAPICalled', params: { type: 'warning', args: [{ value: 'sample' }] } },
      { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'error' } } }]
    await expect(uiConsole({ ...options, level: 'warn' })).resolves.toMatchObject({ coverage: 'current_connection_only', count: 1,
      entries: [{ level: 'warning', args: [{ value: 'sample' }] }], gaps: [] })
    expect(requests.some(item => item.method === 'Runtime.enable')).toBe(true)
  })

  it('dispatches a native mouse move, press and release for a proven target', async () => {
    const xy = { x: 40, y: 70 }
    dom = expr => expr.includes('el.setAttribute(') ? { tag: 'BUTTON', text: 'Send', label: 'Send' }
      : expr.includes('Pointer geometry did not settle') ? xy
        : expr.includes('receipt: window.__nativeUiPointerReceipt') ? { receipt: { trusted: true, targetMatched: true } } : null
    await expect(uiClick({ ...options, selector: '#send', timeoutMs: 200 })).resolves.toMatchObject({ action: 'click', proofChannel: 'ui-pointer', target: xy })
    expect(requests.filter(item => item.method === 'Input.dispatchMouseEvent').map(item => item.params)).toEqual([
      { type: 'mouseMoved', ...xy },
      { type: 'mousePressed', button: 'left', clickCount: 1, ...xy },
      { type: 'mouseReleased', button: 'left', clickCount: 1, ...xy }
    ])
  })

  it('accepts the Wave 1A flat CDP registration as well as the nested record', async () => {
    vi.mocked(loadInstance).mockReturnValue({ id: options.id, state: 'ready', repoRoot, root, workspace: summary.cwd, cdpPort: 12345 })
    await expect(uiRpc({ ...options, methodPath: 'activeRuns' })).resolves.toEqual({ proofChannel: 'preload-rpc', value: [] })
  })

  it('rejects an unexpected discovery target before connecting; closes a legitimate socket on a failing RPC', async () => {
    const wrong = vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify([{
      id: 'page-1', type: 'page', title: 'Scry', url: 'file:///tmp/other/renderer/index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/page-1'
    }])))
    await expect(uiRpc({ ...options, methodPath: 'activeRuns' })).rejects.toMatchObject({ code: 'cdp_target_mismatch' })
    expect(sockets).toHaveLength(0)
    expect(wrong).toHaveBeenCalledTimes(1)
    await expect(uiRpc({ ...options, methodPath: 'missingMethod' })).rejects.toThrow('Unexpected RPC')
    expect(sockets[0].closed).toBe(true)
  })
})

describe('managed chat', () => {
  it('returns an error when steer has no proven live target, without calling the provider', async () => {
    await expect(chatSteer({ ...request })).resolves.toMatchObject({ status: 'not_sent', exitCode: 1, reason: expect.stringContaining('No steerable live run') })
    expect(methods()).not.toContain('steer')
  })

  it.each([
    ['rejected', 'not_sent', 1], ['unavailable', 'not_sent', 1], ['unknown', 'unknown', 8], ['restarted', 'restarted', undefined]
  ] as const)('preserves the steer provider verdict %s and its reason', async (providerStatus, status, exitCode) => {
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => {
      if (method === 'activeRuns') return [{ runId, conversationId: convId, cwd: summary.cwd, providerId: 'codex', externalSessionId: 'native-1' }]
      if (method === 'steer') return { status: providerStatus, reason: 'provider reason' }
      return base(method, ...args)
    })
    const result = await chatSteer({ ...request })
    expect(result).toMatchObject({ providerStatus, status, reason: 'provider reason', runId })
    expect(result.exitCode).toBe(exitCode)
  })

  it('marks a lost steer reply unknown instead of reporting success', async () => {
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => {
      if (method === 'activeRuns') return [{ runId, conversationId: convId, cwd: summary.cwd, providerId: 'codex', externalSessionId: 'native-1' }]
      if (method === 'steer') throw new Error('steer reply lost')
      return base(method, ...args)
    })
    await expect(chatSteer({ ...request })).resolves.toMatchObject({ status: 'unknown', exitCode: 8, reason: 'steer reply lost' })
  })

  it('reserves one conversation before concurrent sends with the same command ID', async () => {
    const bothSelecting = Promise.withResolvers<void>()
    let targets = 0
    const base = rpc.getMockImplementation()!
    const intentPath = join(root, 'send-intents', `${commandId}.json`)
    rpc.mockImplementation(async (method, ...args) => {
      if (method === 'detectFast') {
        if (++targets === 2) bothSelecting.resolve()
        await bothSelecting.promise
        return [{ id: 'codex' }]
      }
      if (method === 'conversations.create') {
        expect(JSON.parse(readFileSync(intentPath, 'utf8'))).toMatchObject({ commandId, conversationId: null })
        return summary
      }
      if (method === 'conversations.preview') {
        expect(JSON.parse(readFileSync(intentPath, 'utf8'))).toMatchObject({ commandId, conversationId: convId })
      }
      return base(method, ...args)
    })
    const send = { ...request, convId: undefined, provider: undefined, wait: false }
    for (const receipt of await Promise.all([chatSend(send), chatSend(send)])) {
      expect(receipt).toMatchObject({ conversationId: convId, commandId, runId, sendStatus: 'accepted' })
    }
    expect(methods().filter(method => method === 'conversations.create')).toHaveLength(1)
    expect(methods().filter(method => method === 'conversations.send')).toHaveLength(1)
  })

  it('does not create again when the conversation creation reply is lost', async () => {
    rpc.mockImplementation(() => { throw new Error('create reply lost') })
    const send = { ...request, convId: undefined, wait: false, timeoutMs: 100 }
    await expect(chatSend(send)).rejects.toMatchObject({ code: 'send_receipt_unknown', details: { commandId, issue: 'create reply lost' } })
    await expect(chatSend(send)).rejects.toMatchObject({ code: 'send_receipt_unknown', details: { commandId } })
    expect(methods()).toEqual(['conversations.create'])
  })
  it('persists the command before dispatch and returns acceptance, not completion, for --no-wait', async () => {
    const base = rpc.getMockImplementation()!
    let intentAtDispatch: unknown
    rpc.mockImplementation((method, ...args) => {
      if (method === 'conversations.send') intentAtDispatch = JSON.parse(readFileSync(join(root, 'send-intents', `${commandId}.json`), 'utf8'))
      return base(method, ...args)
    })
    const receipt = await chatSend({ ...request, wait: false })
    expect(intentAtDispatch).toMatchObject({ conversationId: convId, commandId })
    expect(rpc).toHaveBeenCalledWith('conversations.send', { conversationId: convId, providerId: 'codex', expectedRevision: 1,
      expectedContinuationKey: target.continuationKey, commandId, prompt: 'Hello', attachments: [], selectedItems: [] })
    expect(receipt).toMatchObject({ conversationId: convId, commandId, runId, sendStatus: 'accepted', deliveryStatus: null })
    expect(receipt).not.toHaveProperty('outcome')
    expect(methods()).toEqual(['conversations.read', 'conversations.preview', 'conversations.send'])
  })

  it.each(['completed', 'failed', 'cancelled', 'interrupted'] as const)('tracks an accepted dispatch through to %s', async outcome => {
    const base = rpc.getMockImplementation()!
    let reads = 0
    rpc.mockImplementation((method, ...args) => method === 'conversations.read'
      ? page(++reads > 2 ? { ...accepted, outcome } : pending) : base(method, ...args))
    const events = vi.fn()
    const result = await chatSend({ ...request, stream: true, onEvent: events })
    expect(result).toMatchObject({ runId, sendStatus: 'accepted', terminal: true, status: outcome, outcome, exitCode: outcome === 'completed' ? 0 : 1 })
    expect(reads).toBe(3)
    expect(events.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ type: 'send_intent', commandId: request.commandId }),
      expect.objectContaining({ type: 'send_receipt', runId, sendStatus: 'accepted' }),
      expect.objectContaining({ type: 'status', status: 'unknown' }),
      expect.objectContaining({ type: 'status', status: outcome })
    ])
    expect(methods().some(method => method.startsWith('runTraces.'))).toBe(false)
  })

  it('recovers a lost reply by the original command ID including older pages, without a second dispatch', async () => {
    const base = rpc.getMockImplementation()!
    let committed = false
    rpc.mockImplementation((method, ...args) => {
      if (method === 'conversations.send') { committed = true; throw new Error('reply lost after commit') }
      if (method === 'conversations.read' && committed) {
        return args[1] === 1 ? page(pending) : { ...page(pending, { commandId: 'different-command', runId: 'other-run', ordinal: 2 }), nextBeforeOrdinal: 1 }
      }
      return base(method, ...args)
    })
    const recovered = await chatSend({ ...request, wait: false })
    expect(recovered).toMatchObject({ recovered: true, commandId, runId, deliveryStatus: 'pending' })
    expect(rpc).toHaveBeenCalledWith('conversations.read', convId, 1)
    await expect(chatSend({ ...request, wait: false })).resolves.toEqual(recovered)
    expect(methods().filter(method => method === 'conversations.send')).toHaveLength(1)
    await expect(chatSend({ ...request, prompt: 'Not the old prompt' })).rejects.toMatchObject({ exitCode: 5, code: 'send_intent_conflict' })
  })

  it('an unresolved lost reply fails closed, including on a subsequent invocation', async () => {
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => {
      if (method === 'conversations.send') throw new Error('socket dropped')
      if (method === 'conversations.read') return { ...page(pending), turns: [] }
      return base(method, ...args)
    })
    const send = { ...request, wait: false, timeoutMs: 60 }
    await expect(chatSend(send)).rejects.toMatchObject({ exitCode: 8, details: { commandId, conversationId: convId } })
    await expect(chatSend(send)).rejects.toMatchObject({ exitCode: 8 })
    expect(methods().filter(method => method === 'conversations.send')).toHaveLength(1)
  })

  it('a blocked preview stops before sending or creating an intent file', async () => {
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => method === 'conversations.preview'
      ? { continuation: { kind: 'blocked', reason: 'Provider native rewind is unresolved' } } : base(method, ...args))
    await expect(chatSend(request)).rejects.toMatchObject({ code: 'conversation_continuation_blocked' })
    expect(methods()).toEqual(['conversations.read', 'conversations.preview'])
    expect(() => readFileSync(join(root, 'send-intents', `${commandId}.json`), 'utf8')).toThrow('ENOENT')
  })

  it('returns an actionable pending question with exit 6, then answers with its run identity', async () => {
    const base = rpc.getMockImplementation()!
    const question = { questionId: 'question-1', runId, questionKind: 'permission', questions: [{ question: 'Proceed?',
      options: [{ label: 'Allow', answerValue: 'yes' }] }] }
    rpc.mockImplementation((method, ...args) => method === 'activeRuns'
      ? [{ runId, conversationId: convId, done: false, pendingQuestions: [question] }]
      : method === 'answerQuestion' ? true : base(method, ...args))
    await expect(chatWait({ ...options, convId, runId, timeoutMs: 350 })).resolves.toMatchObject({ status: 'awaiting_input', exitCode: 6, questions: [question] })
    expect(methods()).not.toContain('conversations.read')
    await expect(chatAnswer({ ...options, questionId: question.questionId, answer: 'Allow' })).resolves.toMatchObject({ answered: true, runId })
    expect(rpc).toHaveBeenCalledWith('answerQuestion', { runId, questionId: question.questionId, behavior: 'answered', answers: { 'Proceed?': 'yes' } })
    expect(methods()).not.toContain('stop')
  })

  it('times out with the resumable run ID and never cancels or claims terminal success', async () => {
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => method === 'conversations.read' ? page(accepted) : base(method, ...args))
    await expect(chatWait({ ...options, convId, runId, timeoutMs: 60 })).rejects.toMatchObject({ exitCode: 8, details: { runId, conversationId: convId } })
    expect(rpc).toHaveBeenCalledWith('conversations.read', convId)
    expect(methods()).not.toContain('stop')
  })

  it('closes the observation socket when an IPC never replies and does not stop the run', async () => {
    rpc.mockImplementation(() => new Promise(() => {}))
    await expect(chatWait({ ...options, convId, runId, timeoutMs: 70 })).rejects.toMatchObject({ exitCode: 8, details: { runId } })
    expect(sockets).toHaveLength(1)
    expect(sockets[0].closed).toBe(true)
    expect(methods()).toEqual(['activeRuns'])
  })

  it('preserves unavailable history and does not join both delta and replacement text', async () => {
    rpc.mockResolvedValue({ ...page(accepted), turns: [
      ...page(accepted, { history: { userText: 'prompt', items: [traceDelta, { ...traceDelta, stage: 'text', id: 't2', text: 'Hello world',
        runtimeMetadata: { replacesStreamedText: true } }] } }).turns,
      ...page(pending, { runId: 'run-2', ordinal: 2, unavailableReason: 'archive missing' }).turns
    ] })
    const out = await chatRead({ ...options, convId })
    expect(out.turns).toMatchObject([{ assistantText: 'Hello world', history: { userText: 'prompt' } }, { assistantText: null, unavailableReason: 'archive missing' }])
    expect(out.turns[0].history).not.toHaveProperty('items')
  })

  it('uses authoritative assistant-item reads when the turn omits inline history', async () => {
    const ref = { runId, itemId: 'assistant', contentHash: 'sha256' }
    rpc.mockResolvedValueOnce(page({ ...accepted, nativeItems: [ref] }, { unavailableReason: 'not inline' })).mockResolvedValueOnce('Exact body')
    await expect(chatRead({ ...options, convId })).resolves.toMatchObject({ turns: [{ assistantText: 'Exact body' }] })
    expect(rpc).toHaveBeenCalledWith('conversations.readItem', convId, ref)
  })

  it('keeps attachment content on the supported IPC surfaces', async () => {
    const textPath = join(root, 'notes.txt')
    const imagePath = join(root, 'pixel.png')
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WylsAAAAASUVORK5CYII='
    writeFileSync(textPath, 'line one\nline two')
    writeFileSync(imagePath, Buffer.from(png, 'base64'))
    await chatSend({ ...request, attach: [textPath, imagePath], wait: false })
    expect(rpc).toHaveBeenCalledWith('conversations.send', expect.objectContaining({
      prompt: expect.stringContaining('--- attachment "notes.txt" (17 UTF-8 bytes) ---\nline one\nline two'),
      attachments: [{ kind: 'image', name: 'pixel.png', mimeType: 'image/png', size: Buffer.from(png, 'base64').length, dataBase64: png }]
    }))
  })

  it('deletes only with a matching preview fingerprint', async () => {
    rpc.mockResolvedValueOnce({ conversationId: 'wrong', fingerprint: 'bad' })
    await expect(chatDelete({ ...options, convId })).rejects.toMatchObject({ code: 'deletion_preview_invalid' })
    expect(methods()).toEqual(['conversations.previewDeletion'])
    rpc.mockResolvedValueOnce({ conversationId: convId, fingerprint: 'valid' }).mockResolvedValueOnce({ status: 'deleted' })
    await expect(chatDelete({ ...options, convId })).resolves.toMatchObject({ result: { status: 'deleted' } })
    expect(rpc.mock.calls.slice(1)).toEqual([['conversations.previewDeletion', convId], ['conversations.delete', convId, 'valid']])
  })

  it('only rewinds via an authoritative Codex run ID for the requested ordinal', async () => {
    rpc.mockResolvedValueOnce(page(accepted, { providerId: 'pi' }))
    await expect(chatRewind({ ...options, convId, ordinal: 1 })).rejects.toMatchObject({ code: 'rewind_unsupported_provider' })
    expect(methods()).not.toContain('rewindRun')
    rpc.mockResolvedValueOnce(page(accepted)).mockResolvedValueOnce({ status: 'rewound', discardedFrom: 1 })
      .mockResolvedValueOnce({ ...page(accepted), turns: [] })
    await expect(chatRewind({ ...options, convId, ordinal: 1 })).resolves.toMatchObject({ affected: { fromOrdinal: 1, toOrdinal: 1, runIds: [runId] } })
    expect(rpc).toHaveBeenCalledWith('rewindRun', runId)
  })

  it('hands Chromium the validated image bytes even when the original changes and removes the private copy after load', async () => {
    const image = join(root, 'photo.png')
    const original = Buffer.from('89504e470d0a1a0a000000', 'hex')
    writeFileSync(image, original)
    const renderer = composerFixture()
    renderer.beforeRead = () => writeFileSync(image, 'replaced before opening')
    let staged: string | undefined
    renderer.onFileInput = ([path]) => {
      staged = path
      expect(path).toMatch(/tmp-attachments-/)
      expect(path).not.toBe(image)
      expect(basename(path)).toBe('photo.png')
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(readFileSync(path)).toEqual(original)
      expect(readFileSync(image, 'utf8')).toBe('replaced before opening')
    }
    await expect(chatSend({ ...request, via: 'ui', wait: false, attach: image })).resolves.toMatchObject({ runId, sendStatus: 'accepted' })
    expect(staged && existsSync(staged)).toBe(false)
    expect(readdirSync(root).filter(file => file.startsWith('tmp-attachments-'))).toEqual([])
  })

  it('removes the private image copy when the file chooser rejects it', async () => {
    const image = join(root, 'photo.png')
    writeFileSync(image, Buffer.from('89504e470d0a1a0a000000', 'hex'))
    const renderer = composerFixture()
    renderer.onFileInput = () => { throw new Error('chooser refused the file') }
    await expect(chatSend({ ...request, via: 'ui', wait: false, attach: image })).rejects.toMatchObject({ code: 'ui_send_precondition',
      details: { failedStep: { action: 'attach-images', state: { reason: 'chooser refused the file' } } } })
    expect(readdirSync(root).filter(file => file.startsWith('tmp-attachments-'))).toEqual([])
    expect(renderer.sent).toEqual([])
  })

  it.each(['aim', 'press'] as const)('blocks a conversation switch at %s before the send handler runs', async (phase) => {
    const renderer = composerFixture()
    renderer.onSendPointer = event => {
      if (event === (phase === 'aim' ? 'mouseMoved' : 'mousePressed')) renderer.conversation = 'other-conversation'
    }
    await expect(chatSend({ ...request, via: 'ui', wait: false })).rejects.toMatchObject({ code: 'ui_send_failed', exitCode: 4,
      message: expect.stringContaining('Active conversation') })
    expect(renderer.sent).toEqual([])
    expect(methods()).toEqual(['conversations.read'])
  })

  it('uses the same registered Rotom identity to read controls and send over RPC', async () => {
    const rotom = { providerId: 'rotom', agentProfileId: 'rotom:default' }
    const base = rpc.getMockImplementation()!
    rpc.mockImplementation((method, ...args) => {
      if (method === 'detectFast') return [
        { id: 'pi:rotom', agentProfileId: 'pi:rotom' },
        { id: 'rotom:default', agentProfileId: 'rotom:default' }
      ]
      if (method === 'runControls') return { models: [] }
      if (method === 'conversations.preview') return {
        conversationId: convId, revision: 2, target: { ...rotom, continuationKey: 'verified-profile' },
        continuation: { kind: 'fresh' }, missingItems: []
      }
      return base(method, ...args)
    })
    await expect(chatControls({ ...options, provider: 'rotom' })).resolves.toMatchObject({ context: rotom })
    await expect(chatSend({ ...request, provider: undefined, profile: 'rotom:default', wait: false }))
      .resolves.toMatchObject({ runId, sendStatus: 'accepted' })
    expect(rpc.mock.calls.find(([m]) => m === 'conversations.preview')?.[2]).toMatchObject(rotom)
    expect(rpc.mock.calls.find(([m]) => m === 'conversations.send')?.[1]).toMatchObject(rotom)
  })

  it('sends through a selected Rotom profile without resolving the old Pi alias', async () => {
    const renderer = composerFixture()
    renderer.agentId = 'rotom:default'
    renderer.binding = { id: 'binding', providerId: 'rotom', agentProfileId: renderer.agentId }
    await expect(chatSend({ ...request, via: 'ui', provider: 'rotom', wait: false })).resolves.toMatchObject({
      runId, sendStatus: 'accepted'
    })
    expect(renderer.sent).toEqual([request.prompt])
    expect(methods()).not.toContain('conversations.send')
  })

  it.each(['codex', 'pi:personal'])('blocks a change from pi:work to %s during send', async agentId => {
    const renderer = composerFixture()
    renderer.agentId = 'pi:work'
    renderer.onSendPointer = event => { if (event === 'mousePressed') renderer.agentId = agentId }
    await expect(uiSend({ ...options, convId, prompt: request.prompt, selections: { agentId: 'pi:work' } }))
      .rejects.toThrow('Provider/profile/run controls drifted')
    expect(renderer.sent).toEqual([])
  })

  it.each([['codex', undefined], ['pi', 'personal']])('rejects a fresh turn bound to %s/%s instead of pi/work', async (providerId, agentProfileId) => {
    const renderer = composerFixture()
    renderer.agentId = 'pi:work'
    renderer.binding = { id: 'binding', providerId, agentProfileId }
    await expect(chatSend({ ...request, via: 'ui', provider: 'pi', profile: 'work', wait: false })).rejects.toMatchObject({
      code: 'send_receipt_unknown', exitCode: 8, details: { issue: expect.stringContaining('Provider/profile') }
    })
    expect(renderer.sent).toEqual([request.prompt])
    expect(methods()).not.toContain('conversations.send')
  })

  it.each(['conversation', 'questionId', 'question text'])('does not submit after the displayed %s changes', async change => {
    const renderer = questionFixture()
    renderer.beforeSubmit = () => {
      if (change === 'conversation') renderer.conversation = 'other'
      else if (change === 'questionId') renderer.displayed.questionId = 'other'
      else renderer.displayed.questions[0].question = 'Something else?'
    }
    await expect(uiAnswer(answerOptions)).rejects.toThrow('no answer was submitted')
    expect(renderer.picked).toBe(1)
    expect(renderer.submitted).toBe(0)
    expect(methods()).toEqual(['activeRuns'])
  })

  it.each([['live', 'live_trace'], ['history', 'conversation_history']] as const)('verifies a new matching %s answer receipt', async (outcome, source) => {
    const renderer = questionFixture(outcome)
    await expect(uiAnswer(answerOptions)).resolves.toMatchObject({ state: { answered: true, status: 'accepted',
      receipt: { conversationId: convId, runId, questionId: question.questionId, eventId: intervention.id, source } } })
    expect(renderer.submitted).toBe(1)
  })

  it.each([['cancelled', 'cancelled', 1], ['provider_cancelled', 'cancelled', 1], ['missing', 'unverified', 8], ['stale', 'unverified', 8]] as const)(
    'does not report acceptance after %s evidence', async (outcome, status, exitCode) => {
      const renderer = questionFixture(outcome)
      await expect(uiAnswer(answerOptions)).rejects.toMatchObject({ exitCode, details: { state: { answered: false, status, runId } } })
      expect(renderer.submitted).toBe(1)
    })

  it.each([true, false])('detaches the guard on the first trusted click even without CDP cleanup (allowed: %s)', async allowed => {
    const renderer = composerFixture()
    renderer.loseCleanup = true
    renderer.onSendPointer = event => {
      if (event === 'mousePressed' && !allowed) renderer.conversation = 'other'
    }
    const send = uiSend({ ...options, convId, prompt: request.prompt })
    if (allowed) await expect(send).resolves.toMatchObject({ ok: true })
    else await expect(send).rejects.toThrow('no message was sent')
    expect(renderer.listeners.size).toBe(0)
    expect(renderer.sent).toEqual(allowed ? [request.prompt] : [])
  })

  it('expires an unconsumed click guard in the renderer when CDP is lost', async () => {
    const renderer = composerFixture()
    renderer.loseClick = renderer.loseCleanup = true
    await expect(uiSend({ ...options, convId, prompt: request.prompt })).rejects.toThrow('CDP mouse release lost')
    expect(renderer.listeners.size).toBe(1)
    expect([...renderer.timers.values()]).toEqual([5000])
    for (const expire of renderer.timers.keys()) expire()
    expect(renderer.listeners.size).toBe(0)
    expect(renderer.sent).toEqual([])
  })

  it('does not send a new draft after the active workspace changes', async () => {
    const renderer = composerFixture()
    renderer.conversation = null
    renderer.onSendPointer = event => {
      if (event === 'mousePressed') renderer.workspace = '/tmp/another-workspace'
    }
    await expect(uiSend({ ...options, convId: null, workspace: summary.cwd, prompt: request.prompt })).rejects.toThrow('workspace or composer draft changed')
    expect(renderer.sent).toEqual([])
  })

  it('matches the persisted LF prompt including CRLF text attachments and lone carriage returns', async () => {
    const note = join(root, 'notes.txt')
    const noteText = 'first\r\nsecond\rthird'
    writeFileSync(note, noteText)
    const renderer = composerFixture()
    const result = await chatSend({ ...request, prompt: 'line 1\r\nline 2\rline 3', attach: note, via: 'ui', wait: false })
    expect(result).toMatchObject({ conversationId: convId, runId, sendStatus: 'accepted', proofChannel: 'ui-pointer' })
    expect(renderer.sent).toEqual([`line 1\nline 2\nline 3\n\n--- attachment "notes.txt" (${Buffer.byteLength(noteText)} UTF-8 bytes) ---\nfirst\nsecond\nthird\n--- end attachment ---`])
  })

  it('reports the failed UI step and never falls back to writing RPCs', async () => {
    await expect(chatSend({ ...request, via: 'ui', timeoutMs: 20 })).rejects.toMatchObject({ code: 'ui_send_precondition',
      details: { failedStep: { action: 'select-project', proofChannel: 'ui-pointer' } } })
    expect(methods()).toEqual(['conversations.read'])
    expect(requests.some(item => item.method.startsWith('Input.'))).toBe(false)
  })
})
