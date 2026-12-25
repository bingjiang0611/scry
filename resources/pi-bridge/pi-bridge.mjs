// App-owned Pi extension: the Scry bridge.
//
// It does two things the host cannot do from outside the Pi process:
//   1. install the community session-liveness registry (R1) so an extension can keep its process
//      alive while it still owes the conversation a result;
//   2. answer a small, fixed set of host requests over a private request directory, and report
//      task/delivery evidence over the reserved `setStatus` key.
//
// It is not a security boundary. It runs with the user's own permissions, and every request is
// still re-authorized and re-resolved by the host. Nothing here accepts arbitrary event names,
// commands, paths, scripts or free-form parameters.
import { lstat, readdir, readFile, unlink, watch } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'

const STATUS_KEY = 'scry.pi.bridge.v1'
const LIVENESS_KEY = Symbol.for('@agegr/pi-web/session-liveness/v1')
const READY_EVENT = 'subagents:rpc:v1:ready'
const REQUEST_EVENT = 'subagents:rpc:v1:request'
const REPLY_PREFIX = 'subagents:rpc:v1:reply:'
const DELIVERY_EVENT = 'subagents:rpc:v1:delivery'
const TASK_EVENTS = {
  'subagent:async-started': 'started',
  'subagent:async-complete': 'complete',
  'subagent:process-terminal': 'terminal'
}
const REQUEST_FILE = /^req-([a-f0-9]{32})\.json$/
const REQUEST_MAX_BYTES = 16 * 1024
const REQUEST_MAX_AGE_MS = 60_000
const REQUEST_TIMEOUT_MS = 5_000
const MAX_TASKS = 32
const MAX_LABEL = 120
const MAX_CHILDREN = 32
const ALL_STATES = new Set(['queued', 'running', 'paused', 'complete', 'failed', 'stopped', 'rejected'])
const ALL_KINDS = new Set(['subagent', 'workflow', 'step'])
const ALL_OWNERS = new Set(['native', 'intercom', 'none'])
const ALL_PHASES = new Set(['pending', 'accepted', 'failed', 'unknown'])

function text(value, max = MAX_LABEL) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function safeState(value) {
  if (value === undefined || value === null) return undefined
  if (value === 'completed') return 'complete'
  if (value === 'pending') return 'queued'
  return typeof value === 'string' && ALL_STATES.has(value) ? value : undefined
}

/**
 * The registry is shared with Rotom and any other extension that follows the community contract.
 * A version we do not understand is left untouched: installing our own would make two entries
 * disagree about the same session.
 */
function installLivenessRegistry() {
  const current = globalThis[LIVENESS_KEY]
  if (current !== undefined) {
    return current && current.version === 1 && typeof current.register === 'function' ? current : undefined
  }
  const entries = new Set()
  const registry = {
    version: 1,
    register(entry) {
      if (!isRecord(entry) || typeof entry.isActive !== 'function') {
        throw new TypeError('session-liveness register() requires isActive()')
      }
      const record = Object.freeze({
        name: text(entry.name, 64),
        sessionId: text(entry.sessionId, 256),
        sessionFile: typeof entry.sessionFile === 'string' ? entry.sessionFile : undefined,
        isActive: entry.isActive
      })
      entries.add(record)
      let released = false
      return () => {
        if (released) return
        released = true
        entries.delete(record)
      }
    },
    active() {
      let active = false
      for (const entry of entries) {
        try {
          if (entry.isActive() !== false) active = true
        } catch {
          // A callback that throws cannot prove the session is idle. Protection wins.
          active = true
        }
      }
      return active
    },
    size() {
      return entries.size
    }
  }
  globalThis[LIVENESS_KEY] = registry
  return registry
}

function normalizeTask(task, depth = 0) {
  if (!isRecord(task) || depth > 4) return undefined
  const runId = text(task.runId, 256)
  const attemptId = text(task.attemptId, 256)
  const state = safeState(task.state) ?? (task.state === 'unknown' ? 'unknown' : undefined)
  if (!runId || !attemptId || state === undefined) return undefined
  const kind = typeof task.kind === 'string' && ALL_KINDS.has(task.kind) ? task.kind : 'unknown'
  const children = Array.isArray(task.children) && depth < 4
    ? task.children.slice(0, MAX_CHILDREN).map((child) => normalizeTask(child, depth + 1)).filter(Boolean)
    : []
  return {
    runId,
    attemptId,
    kind,
    state,
    label: text(task.label) || runId.slice(0, 64),
    canInspect: task.canInspect === true,
    canStop: task.canStop === true && state !== 'complete' && state !== 'failed' && state !== 'stopped' && state !== 'rejected',
    ...(text(task.parentId, 256) ? { parentId: text(task.parentId, 256) } : {}),
    ...(text(task.childId, 256) ? { childId: text(task.childId, 256) } : {}),
    ...(text(task.toolCallId, 256) ? { toolCallId: text(task.toolCallId, 256) } : {}),
    ...(children.length > 0 ? { children } : {})
  }
}

// Rotom keys persistent work by the exact file Pi supplied. Never send that path to the host.
function matchesSession(identity, sessionId, sessionFile) {
  return typeof identity === 'string' && identity.length > 0 && (identity === sessionId || identity === sessionFile)
}

function normalizeDelivery(raw, sessionId, sessionFile) {
  if (!isRecord(raw)) return undefined
  const deliveryId = text(raw.deliveryId, 256)
  if (!deliveryId) return undefined
  if (!matchesSession(raw.sessionId, sessionId, sessionFile)) return undefined
  const owner = typeof raw.owner === 'string' && ALL_OWNERS.has(raw.owner) ? raw.owner : 'none'
  const phase = typeof raw.phase === 'string' && ALL_PHASES.has(raw.phase) ? raw.phase : 'unknown'
  const members = Array.isArray(raw.members)
    ? raw.members.slice(0, 64).map((member) => isRecord(member) ? {
        runId: text(member.runId, 256), attemptId: text(member.attemptId, 256)
      } : undefined).filter((member) => member && member.runId && member.attemptId)
    : []
  if (members.length === 0) return undefined
  return {
    sessionId,
    deliveryId,
    members,
    owner,
    phase,
    revision: finite(raw.revision) ? Math.trunc(raw.revision) : 0,
    ...(text(raw.receiptId, 256) ? { receiptId: text(raw.receiptId, 256) } : {}),
    ...(text(raw.nativeTurnId, 256) ? { nativeTurnId: text(raw.nativeTurnId, 256) } : {})
  }
}

export default function (pi) {
  const registry = installLivenessRegistry()
  const instanceId = randomUUID()
  const requestDir = process.env.SCRY_PI_BRIDGE_DIR
  delete process.env.SCRY_PI_BRIDGE_DIR
  delete process.env.SCRY_PI_BRIDGE_NONCE

  let seq = 0
  let ui = undefined
  let sessionId = undefined
  let sessionFile = undefined
  let capabilities = { snapshot: false, inspect: false, resultDelivery: false, stop: false, status: false, hostDelivery: false, liveness: Boolean(registry), methods: [] }
  const watchController = new AbortController()
  let closed = false
  let scanTimer
  const processed = new Map()
  const pending = new Map()
  const busOff = []
  const liveTasks = new Map()
  const deliveries = new Map()

  const emitFrame = (frame) => {
    try {
      if (!ui || typeof ui.setStatus !== 'function') return
      seq += 1
      const payload = { v: 1, instanceId, sessionId: sessionId ?? null, seq, ...frame }
      ui.setStatus(STATUS_KEY, JSON.stringify(payload))
    } catch {
      // A shut-down UI means the host will see `gone` or the process exit. Never throw into Pi.
    }
  }

  const bridgeClosed = { ok: false, error: { code: 'closed', message: 'bridge closed' } }
  const busRequest = (method, params) => new Promise((resolve) => {
    if (closed) return resolve(bridgeClosed)
    const requestId = randomUUID().replaceAll('-', '').slice(0, 32)
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { off() } catch { /* listener may already be gone */ }
      pending.delete(requestId)
      resolve(value)
    }
    const off = pi.events.on(`${REPLY_PREFIX}${requestId}`, (data) => {
      if (!isRecord(data) || data.requestId !== requestId) return
      finish(data.success === true
        ? { ok: true, data: data.data }
        : { ok: false, error: { code: text(isRecord(data.error) ? data.error.code : '', 64) || 'execution_failed', message: text(isRecord(data.error) ? data.error.message : '', 500) || 'provider rejected the request' } })
    })
    const timer = setTimeout(() => finish({ ok: false, error: { code: 'timeout', message: `${method} timed out` } }), REQUEST_TIMEOUT_MS)
    timer.unref?.()
    pending.set(requestId, finish)
    try {
      pi.events.emit(REQUEST_EVENT, { version: 1, requestId, method, params: params ?? {}, source: { extension: 'scry.pi.bridge' } })
    } catch (error) {
      finish({ ok: false, error: { code: 'emit_failed', message: String(error && error.message ? error.message : error).slice(0, 200) } })
    }
  })

  const readCapabilities = (data) => {
    if (!isRecord(data)) return capabilities
    const advertised = isRecord(data.capabilities) ? data.capabilities : {}
    const versioned = (value) => isRecord(value) && value.version === 1
    return {
      snapshot: versioned(advertised.snapshot),
      inspect: versioned(advertised.inspect),
      resultDelivery: versioned(advertised.resultDelivery),
      // `stop` is already a v1 method; per-task canStop still gates it in the host.
      stop: advertised.stop === true,
      status: advertised.status === true,
      hostDelivery: advertised.hostDelivery === true,
      liveness: Boolean(registry),
      methods: Array.isArray(data.methods) ? data.methods.filter((method) => typeof method === 'string').slice(0, 32) : []
    }
  }

  const ping = async () => {
    const reply = await busRequest('ping', {})
    if (reply.ok) capabilities = readCapabilities(reply.data)
    return reply
  }

  const snapshotFromBus = async (params) => {
    // The extension may publish snapshot support without a successful handshake.
    // Attempt the read and let an unsupported extension answer honestly.
    const reply = await busRequest('snapshot', isRecord(params) && text(params.id, 256) ? { id: text(params.id, 256) } : {})
    if (!reply.ok) return reply
    const data = isRecord(reply.data) ? reply.data : {}
    if (!matchesSession(data.sessionId, sessionId, sessionFile)) {
      return { ok: false, error: { code: 'session_mismatch', message: 'snapshot belongs to another session' } }
    }
    const rawTasks = Array.isArray(data.tasks) ? data.tasks : []
    const tasks = rawTasks.slice(0, MAX_TASKS).map((task) => normalizeTask(task)).filter(Boolean)
    const rawDeliveries = Array.isArray(data.deliveries) ? data.deliveries : []
    const normalizedDeliveries = rawDeliveries
      .map((delivery) => normalizeDelivery(delivery, sessionId, sessionFile))
      .filter(Boolean)
    const truncated = tasks.length !== rawTasks.length || normalizedDeliveries.length !== rawDeliveries.length
    return {
      ok: true,
      data: {
        sessionId,
        revision: finite(data.revision) ? Math.trunc(data.revision) : 0,
        complete: data.complete === true && !truncated,
        tasks,
        deliveries: normalizedDeliveries
      }
    }
  }

  const inspectTask = async (params) => {
    if (!capabilities.inspect) {
      return { ok: false, error: { code: 'unsupported', message: 'inspect capability is not advertised' } }
    }
    const id = text(isRecord(params) ? params.id : '', 256)
    if (!id) return { ok: false, error: { code: 'invalid_params', message: 'inspect requires an id' } }
    const childId = text(isRecord(params) ? params.childId : '', 256)
    const lines = isRecord(params) && finite(params.lines) ? Math.min(400, Math.trunc(params.lines)) : undefined
    return busRequest('inspect', { id, ...(childId ? { childId } : {}), ...(lines ? { lines } : {}) })
  }

  const stopTask = async (params) => {
    const id = text(isRecord(params) ? params.id : '', 256)
    if (!id) return { ok: false, error: { code: 'invalid_params', message: 'stop requires an id' } }
    // The host resolves and authorizes the target; this only forwards the exact top-level id.
    return busRequest('stop', { id })
  }

  const probeIdle = () => {
    if (!registry) {
      return { status: 'disabled', detail: 'an incompatible session-liveness registry is installed' }
    }
    let registryActive = false
    try {
      registryActive = registry.active() === true
    } catch {
      return { status: 'unknown', detail: 'liveness callbacks could not be read' }
    }
    const activeTasks = [...liveTasks.values()].filter((task) =>
      !['complete', 'failed', 'stopped', 'rejected'].includes(task.state)).length
    const openDeliveries = [...deliveries.values()].filter((delivery) =>
      delivery.phase === 'pending' || delivery.phase === 'unknown').length
    if (registryActive || activeTasks > 0 || openDeliveries > 0) {
      return { status: 'active', detail: 'registered work or an open delivery remains' }
    }
    return { status: 'idle', detail: 'no registered work' }
  }

  const handleRequest = async (request) => {
    switch (request.op) {
      case 'ping':
        return { ok: true, data: {
          instanceId, sessionId: sessionId ?? null,
          capabilities: { ...capabilities, liveness: Boolean(registry) }
        } }
      case 'probeIdle':
        return { ok: true, data: probeIdle() }
      case 'readTasks':
        return snapshotFromBus(request.params)
      case 'inspect':
        return inspectTask(request.params)
      case 'stop':
        return stopTask(request.params)
      default:
        return { ok: false, error: { code: 'unsupported_op', message: 'unknown bridge operation' } }
    }
  }

  const handleFrame = async (requestId, request) => {
    try {
      const result = closed ? bridgeClosed : await handleRequest(request)
      emitFrame(result.ok
        ? { type: 'reply', requestId, ok: true, data: result.data }
        : { type: 'reply', requestId, ok: false, error: result.error })
    } catch {
      emitFrame({ type: 'reply', requestId, ok: false, error: { code: 'execution_failed', message: 'bridge request failed' } })
    }
  }

  const scan = async () => {
    if (!requestDir || closed || !sessionId) return
    let names
    try {
      names = await readdir(requestDir)
    } catch {
      return
    }
    for (const name of names.slice(0, 32)) {
      const match = REQUEST_FILE.exec(name)
      if (!match) continue
      const requestId = match[1]
      if (processed.has(requestId)) continue
      const path = join(requestDir, name)
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.isSymbolicLink() || info.size > REQUEST_MAX_BYTES) continue
        if (Date.now() - info.mtimeMs > REQUEST_MAX_AGE_MS) continue
        const raw = JSON.parse(await readFile(path, 'utf8'))
        if (!isRecord(raw) || raw.v !== 1 || raw.requestId !== requestId ||
          typeof raw.op !== 'string' || !['ping', 'probeIdle', 'readTasks', 'inspect', 'stop'].includes(raw.op)) continue
        // Watch and polling can finish reading the same request before either unlinks it.
        if (closed || processed.has(requestId)) continue
        processed.set(requestId, Date.now())
        // The host writes atomically; unlink now so a crash cannot replay the same request.
        await unlink(path).catch(() => undefined)
        void handleFrame(requestId, raw)
      } catch {
        // Malformed or vanished files are ignored; the host times out and reports it.
      }
    }
    for (const [id, at] of processed) {
      if (Date.now() - at > 5 * 60_000) processed.delete(id)
    }
  }

  const startWatching = async () => {
    if (!requestDir) return
    try {
      if (!isAbsolute(requestDir)) return
      const info = await lstat(requestDir)
      if (!info.isDirectory() || info.isSymbolicLink()) return
      await access(requestDir, fsConstants.R_OK)
      // 0700 is created by the host; refuse a world-readable directory instead of trusting it.
      if ((info.mode & 0o077) !== 0) return
      const watcher = watch(requestDir, { persistent: false, signal: watchController.signal })
      void (async () => {
        for await (const _event of watcher) {
          if (closed) return
          void scan()
        }
      })().catch(() => undefined)
      void scan()
    } catch {
      // The host falls back to no bridge; standard RPC and passive evidence still work.
    }
  }

  const subscribeBus = () => {
    busOff.push(pi.events.on(READY_EVENT, (data) => {
      capabilities = readCapabilities(data)
      emitFrame({ type: 'ready', capabilities })
    }))
    busOff.push(pi.events.on(DELIVERY_EVENT, (raw) => {
      const delivery = normalizeDelivery(raw, sessionId, sessionFile)
      if (!delivery) return
      deliveries.set(delivery.deliveryId, delivery)
      emitFrame({ type: 'delivery', delivery })
    }))
    for (const [event, phase] of Object.entries(TASK_EVENTS)) {
      busOff.push(pi.events.on(event, (raw) => {
        if (!isRecord(raw)) return
        if (raw.sessionId !== undefined && !matchesSession(raw.sessionId, sessionId, sessionFile)) return
        const runId = text(raw.runId ?? raw.id ?? raw.asyncId, 256)
        if (!runId) return
        const state = safeState(raw.state ?? raw.status) ??
          (phase === 'started' ? 'running' : phase === 'complete' ? 'complete' : undefined)
        if (!state) return
        const mode = typeof raw.mode === 'string' && raw.mode === 'workflow' ? 'workflow' : 'subagent'
        liveTasks.set(runId, { runId, state })
        emitFrame({
          type: 'task',
          event: phase,
          task: {
            runId,
            attemptId: runId,
            kind: mode,
            state,
            label: text(raw.agent) || text(raw.label) || runId.slice(0, 64),
            ...(text(raw.parentWorkflowRunId, 256) ? { parentId: text(raw.parentWorkflowRunId, 256) } : {})
          }
        })
      }))
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    ui = ctx.ui
    sessionId = ctx.sessionManager.getSessionId() ?? undefined
    sessionFile = ctx.sessionManager.getSessionFile() ?? undefined
    emitFrame({ type: 'ready', version: 1, capabilities })
    subscribeBus()
    await ping()
    if (closed) return
    emitFrame({ type: 'ready', version: 1, capabilities })
    await startWatching()
    if (closed) return
    scanTimer = setInterval(() => { void scan() }, 2_000)
    scanTimer.unref?.()
  })

  pi.on('session_shutdown', async () => {
    if (closed) return
    closed = true
    clearInterval(scanTimer)
    for (const off of busOff.splice(0)) { try { off?.() } catch { /* already gone */ } }
    for (const finish of pending.values()) finish(bridgeClosed)
    watchController.abort()
    emitFrame({ type: 'gone' })
  })
}
