import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadInstance } from './registry.mjs'
import { chatAnswer, chatDelete, chatRead, chatRewind, chatSend, chatWait } from './chat.mjs'
import { parseUiKey, uiClick, uiConsole, uiKey, uiRpc } from './ui.mjs'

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
      if (method !== 'Runtime.evaluate') return {}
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
    writeFileSync(join(directory, 'exceptions.jsonl'), '{"ts":"2026-11-01T00:00:03Z","message":"crash"}\n{')
    writeFileSync(join(directory, 'lifecycle.jsonl'), '{"event":"gap","startedAt":"a","resumedAt":"b"}\n')
    const output = await uiConsole({ ...options, level: 'error', tail: 1 })
    expect(output).toMatchObject({ coverage: 'observer', count: 2, invalidLines: 1,
      gaps: [{ event: 'gap', startedAt: 'a', resumedAt: 'b' }], entries: [{ message: 'crash', source: 'exceptions' }] })
    expect(sockets).toHaveLength(0)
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

  it('reports the failed UI step and never falls back to writing RPCs', async () => {
    await expect(chatSend({ ...request, via: 'ui', timeoutMs: 20 })).rejects.toMatchObject({ code: 'ui_send_precondition',
      details: { failedStep: { action: 'select-project', proofChannel: 'ui-pointer' } } })
    expect(methods()).toEqual(['conversations.read'])
    expect(requests.some(item => item.method.startsWith('Input.'))).toBe(false)
  })
})
