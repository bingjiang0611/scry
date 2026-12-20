import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assertWritableTarget, writeAtomicJson } from './registry.mjs'

/** @typedef {{send: (method: string, params?: Record<string, unknown>) => Promise<any>, on: (listener: (event: {method: string, params: any}) => void) => () => void, close: () => void}} Cdp */
/** @type {{waitForTarget: (port: number, child?: undefined, timeout?: number) => Promise<{page: {id: string, url: string, webSocketDebuggerUrl: string}}>, connectCdp: (url: string) => Cdp, freePort: () => Promise<number>, rendererEvaluator: (cdp: Cdp) => (expression: string) => Promise<any>}} */
const cdpHelpers = await import(String('../electron-security-cdp.mjs'))
export const { waitForTarget, connectCdp, freePort, rendererEvaluator } = cdpHelpers

export const observerPath = fileURLToPath(import.meta.url)
const kinds = /** @type {const} */ (['console', 'exceptions', 'lifecycle'])
/** @typedef {typeof kinds[number]} Kind */
/** @typedef {{ts: string, generation: number, pageUrl: string, seq: number, level?: string, [key: string]: unknown}} Entry */
const MAX_BYTES = 1024 * 1024

/** @param {string} instanceRoot */
export function observerPaths(instanceRoot) {
  const dir = join(instanceRoot, 'obs')
  return { dir, console: join(dir, 'console.jsonl'), exceptions: join(dir, 'exceptions.jsonl'), lifecycle: join(dir, 'lifecycle.jsonl') }
}

/** @param {string} obsDir @param {{kind?: Kind|'all', tail?: number, level?: string}} [options] @returns {Entry[]} */
export function readObserverLogs(obsDir, { kind = 'all', tail = 100, level } = {}) {
  if (kind !== 'all' && !kinds.includes(kind)) throw new Error('Unknown observer log kind')
  if (!Number.isSafeInteger(tail) || tail < 0) throw new Error('Invalid observer tail')
  if (!tail) return []
  return (kind === 'all' ? kinds : [kind]).flatMap(name => {
    const file = join(obsDir, `${name}.jsonl`)
    return [`${file}.1`, file].flatMap(path => {
      try {
        // An append in progress is not a complete record yet.
        return readFileSync(path, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
    })
  }).filter(row => !level || row.level === level)
    .sort((a, b) => a.generation - b.generation || a.seq - b.seq).slice(-tail)
}

/** @template T @param {Promise<T>} work @param {number} ms @param {AbortSignal} [signal] */
export async function cdpDeadline(work, ms, signal) {
  const timer = new AbortController()
  try {
    return await Promise.race([work, delay(ms, undefined, {
      signal: signal ? AbortSignal.any([timer.signal, signal]) : timer.signal
    }).then(() => { throw new Error('CDP command timed out') })])
  } finally {
    timer.abort()
  }
}

/** @param {{port: number, outDir: string, generation: number, signal: AbortSignal, maxBytes?: number}} options */
export async function startObserver({ port, outDir, generation, signal, maxBytes = MAX_BYTES }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error('Invalid observer port or generation')
  }
  assertWritableTarget(outDir)
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  let seq = readObserverLogs(outDir, { tail: 1 }).find(row => row.generation === generation)?.seq ?? 0
  let pageUrl = ''
  let targetId = ''
  let gap = new Date().toISOString()
  let initial = seq === 0
  let lastContact = gap
  let connected = false
  /** @param {Kind} kind @param {Record<string, unknown>} data */
  const append = (kind, data) => {
    const path = join(outDir, `${kind}.jsonl`)
    const entry = { ts: new Date().toISOString(), generation, targetId, pageUrl, seq: ++seq }
    let line = JSON.stringify({ ...data, ...entry }) + '\n'
    if (Buffer.byteLength(line) > maxBytes) line = JSON.stringify({ ...entry, truncated: true, event: data.event, level: data.level }) + '\n'
    if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > maxBytes) {
      const older = `${path}.1`
      if (existsSync(older)) {
        const last = readFileSync(older, 'utf8').trimEnd().split('\n').at(-1)
        writeAtomicJson(`${path}.coverage.json`, { droppedThrough: JSON.parse(last).ts })
      } else if (!existsSync(`${path}.coverage.json`)) {
        writeAtomicJson(`${path}.coverage.json`, { droppedThrough: null })
      }
      renameSync(path, older)
    }
    appendFileSync(path, line, { mode: 0o600 })
  }
  /** @param {string} event */
  const resume = event => {
    if (gap) {
      append('lifecycle', { event: 'gap', startedAt: gap, resumedAt: new Date().toISOString(), ...(initial ? { initial: true } : {}) })
      gap = ''
    }
    initial = false
    append('lifecycle', { event })
  }
  while (!signal.aborted) {
    /** @type {Cdp|undefined} */
    let cdp
    try {
      const { page } = await waitForTarget(port, undefined, 600)
      signal.throwIfAborted()
      pageUrl = page.url
      targetId = page.id
      cdp = connectCdp(page.webSocketDebuggerUrl)
      cdp.on(({ method, params }) => {
        if (method === 'Runtime.consoleAPICalled') {
          append('console', { event: method, level: params.type, args: params.args.map((/** @type {any} */ arg) => arg.value ?? arg.description ?? arg.type) })
        } else if (method === 'Log.entryAdded') {
          append('console', { event: method, level: params.entry.level, text: params.entry.text, source: params.entry.source })
        } else if (method === 'Runtime.exceptionThrown') {
          append('exceptions', { event: method, level: 'error', details: params.exceptionDetails })
        } else if (method === 'Runtime.executionContextsCleared' || method === 'Inspector.targetCrashed') {
          if (connected) gap ||= new Date().toISOString()
          append('lifecycle', { event: method })
        } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
          pageUrl = params.frame.url
          append('lifecycle', { event: method })
        } else if (method === 'Page.loadEventFired' && connected) resume(method)
      })
      const client = cdp
      for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable', 'Inspector.enable']) {
        await cdpDeadline(client.send(method), 2000, signal)
      }
      connected = true
      lastContact = new Date().toISOString()
      append('lifecycle', { event: 'subscriptions_enabled', subscriptions: { console: true, exceptions: true } })
      resume('attached')
      for (;;) {
        await delay(350, undefined, { signal })
        await cdpDeadline(client.send('Runtime.evaluate', { expression: 'void 0' }), 1500, signal)
        lastContact = new Date().toISOString()
      }
    } catch {
      if (connected && !signal.aborted) {
        gap ||= lastContact
        append('lifecycle', { event: 'disconnected', startedAt: gap })
      }
    } finally {
      connected = false
      cdp?.close()
    }
    if (!signal.aborted) await delay(150, undefined, { signal }).catch(() => {})
  }
  append('lifecycle', { event: 'stopped', ...(gap ? { startedAt: gap } : {}) })
}

if (process.argv[1] && resolve(process.argv[1]) === observerPath) {
  const argv = process.argv.slice(2)
  const port = Number(argv[argv.indexOf('--port') + 1])
  const outDir = argv.includes('--out-dir') ? argv[argv.indexOf('--out-dir') + 1] : undefined
  const generation = Number(argv[argv.indexOf('--generation') + 1])
  const abort = new AbortController()
  process.once('SIGTERM', () => abort.abort())
  process.once('SIGINT', () => abort.abort())
  if (!outDir) throw new Error('--out-dir is required')
  await startObserver({ port, outDir, generation, signal: abort.signal })
}
