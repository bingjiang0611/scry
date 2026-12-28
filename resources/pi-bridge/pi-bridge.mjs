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
import { Buffer } from 'node:buffer'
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
const MAX_MODEL_ATTEMPTS = 32
const MAX_FRAME_BYTES = 16 * 1024
const ALL_STATES = new Set(['queued', 'running', 'paused', 'complete', 'failed', 'stopped', 'rejected'])
const TERMINAL_TASK_STATES = new Set(['complete', 'failed', 'stopped', 'rejected'])
const ALL_KINDS = new Set(['subagent', 'workflow', 'step'])
const ALL_OWNERS = new Set(['native', 'intercom', 'none', 'host'])
const ALL_PHASES = new Set(['pending', 'accepted', 'failed', 'unknown'])

function text(value, max = MAX_LABEL) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

// An invalid id must not collapse into another task's key or fall back to an unscoped request.
function identityId(value) {
  if (value == null || value === '') return undefined
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return null
  const id = value.trim()
  return id && id.length <= 256 ? id : null
}

function taskIdentity(task, id = task.runId, parent = task.parentId) {
  const runId = identityId(id)
  const attemptId = identityId(task.attemptId)
  const parentId = identityId(parent)
  const childId = identityId(task.childId)
  const toolCallId = identityId(task.toolCallId)
  if (!runId || attemptId === null || parentId === null || childId === null || toolCallId === null) return
  return {
    runId,
    ...(attemptId ? { attemptId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(childId ? { childId } : {}),
    ...(toolCallId ? { toolCallId } : {})
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function titledByProtocol(raw) {
  return raw.displayTitle !== undefined || raw.agentName !== undefined
}

function protocolTitleFields(raw) {
  return {
    ...(raw.displayTitle !== undefined ? { displayTitle: text(raw.displayTitle, 120) } : {}),
    ...(raw.agentName !== undefined ? { agentName: text(raw.agentName, 80) } : {})
  }
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cost', 'turns']

function normalizeUsage(raw) {
  if (!isRecord(raw)) return undefined
  const usage = {}
  for (const field of USAGE_FIELDS) {
    if (finite(raw[field])) usage[field] = raw[field]
  }
  if (Object.keys(usage).length === 0) return undefined
  const observed = (usage.turns ?? 0) > 0 || USAGE_FIELDS
    .filter((field) => field !== 'turns')
    .some((field) => (usage[field] ?? 0) > 0)
  return observed ? usage : undefined
}

// Per-attempt runtime evidence only: requested models are not actual attempts. The host computes
// usage coverage and drops unobserved placeholders so this bridge stays a field whitelist.
function normalizeModelAttempts(raw) {
  if (!Array.isArray(raw)) return undefined
  const attempts = []
  let truncated = false
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (item.truncated === true) {
      truncated = true
      continue
    }
    if (typeof item.success !== 'boolean') continue
    if (attempts.length >= MAX_MODEL_ATTEMPTS) {
      truncated = true
      break
    }
    const rawModel = text(item.model, 256)
    const model = rawModel && rawModel.toLowerCase() !== 'default' ? rawModel : undefined
    const exitCode = typeof item.exitCode === 'number' && Number.isInteger(item.exitCode) && Math.abs(item.exitCode) <= 255
      ? item.exitCode : undefined
    const error = text(item.error, 1) !== ''
      ? (exitCode !== undefined && exitCode !== 0 ? 'nonzero_exit' : 'reported') : undefined
    const usage = normalizeUsage(item.usage)
    attempts.push({
      ...(model ? { model } : {}),
      success: item.success,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(error ? { error } : {}),
      ...(usage ? { usage } : {})
    })
  }
  if (truncated) attempts.push({ truncated: true })
  return attempts.length > 0 ? attempts : undefined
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

function normalizeTaskNode(task, depth, scopeId) {
  if (!isRecord(task) || depth > 4) return undefined
  const identity = taskIdentity(task)
  if (!identity?.attemptId) return { matched: false, lost: true, truncated: true, task: undefined }
  const selfMatch = scopeId === undefined || identity.runId === scopeId || identity.childId === scopeId
  const childList = Array.isArray(task.children) ? task.children : undefined
  const rawChildren = depth < 4 ? childList : undefined
  let truncated = depth >= 4 && childList !== undefined && childList.length > 0
  let childMatched = false
  let lost = false
  let children
  if (scopeId === undefined || selfMatch) {
    if (rawChildren) {
      if (rawChildren.length > MAX_CHILDREN) truncated = true
      const limit = Math.min(rawChildren.length, MAX_CHILDREN)
      for (let i = 0; i < limit; i++) {
        const entry = normalizeTaskNode(rawChildren[i], depth + 1, undefined)
        if (!entry || !entry.task) { truncated = true; continue }
        if (entry.truncated) truncated = true
        children ??= []
        children.push(entry.task)
      }
    }
  } else if (rawChildren) {
    for (let i = 0; i < rawChildren.length; i++) {
      const entry = normalizeTaskNode(rawChildren[i], depth + 1, scopeId)
      if (!entry) continue
      if (entry.lost) lost = true
      if (!entry.matched) continue
      childMatched = true
      if (entry.truncated) truncated = true
      if (!entry.task) { lost = true; continue }
      if (children && children.length >= MAX_CHILDREN) { truncated = true; continue }
      children ??= []
      children.push(entry.task)
    }
  } else if (scopeId !== undefined && childList !== undefined && childList.length > 0) {
    // The requested id may be below the structural depth cap; this reply cannot prove absence.
    lost = true
  }
  const hasScope = selfMatch || childMatched || lost
  if (scopeId !== undefined && !selfMatch && (!children || children.length === 0)) {
    return { matched: false, lost: hasScope, truncated: hasScope, task: undefined }
  }
  const state = safeState(task.state) ?? (task.state === 'unknown' ? 'unknown' : undefined)
  if (state === undefined) {
    if (scopeId === undefined) return undefined
    return { matched: hasScope, lost: hasScope, truncated: hasScope, task: undefined }
  }
  const kind = typeof task.kind === 'string' && ALL_KINDS.has(task.kind) ? task.kind : 'unknown'
  const modelAttempts = normalizeModelAttempts(task.modelAttempts)
  const normalized = {
    ...identity,
    kind,
    state,
    // New-protocol fields keep their presence (even empty/placeholder) so the host never falls
    // back to a legacy raw prompt label; old-protocol rows keep forwarding that label.
    ...(titledByProtocol(task) ? {} : { label: text(task.label) || identity.runId.slice(0, 64) }),
    ...protocolTitleFields(task),
    ...(modelAttempts ? { modelAttempts } : {}),
    canInspect: task.canInspect === true,
    canStop: task.canStop === true && state !== 'complete' && state !== 'failed' && state !== 'stopped' && state !== 'rejected',
    ...(children && children.length > 0 ? { children } : {})
  }
  return { matched: true, lost, truncated, task: normalized }
}

// Rotom keys persistent work by the exact file Pi supplied. Never send that path to the host.
function matchesSession(identity, sessionId, sessionFile) {
  return typeof identity === 'string' && identity.length > 0 && (identity === sessionId || identity === sessionFile)
}

function normalizeDelivery(raw, sessionId, sessionFile) {
  if (!isRecord(raw)) return undefined
  const deliveryId = identityId(raw.deliveryId)
  if (!deliveryId) return undefined
  if (!matchesSession(raw.sessionId, sessionId, sessionFile)) return undefined
  const owner = typeof raw.owner === 'string' && ALL_OWNERS.has(raw.owner) ? raw.owner : 'none'
  const phase = typeof raw.phase === 'string' && ALL_PHASES.has(raw.phase) ? raw.phase : 'unknown'
  if (!Array.isArray(raw.members) || !raw.members.length || raw.members.length > 64) return undefined
  const members = []
  for (const member of raw.members) {
    if (!isRecord(member)) return undefined
    const runId = identityId(member.runId)
    const attemptId = identityId(member.attemptId)
    if (!runId || !attemptId) return undefined
    members.push({ runId, attemptId })
  }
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

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function frameBytes(value) {
  return serializedBytes(value)
}

const TRUNCATED_MARKER_BYTES = serializedBytes({ truncated: true })

function splitAttempts(value) {
  const attempts = Array.isArray(value) ? value.filter((item) => !(isRecord(item) && item.truncated === true)) : []
  const truncated = Array.isArray(value) && value.some((item) => isRecord(item) && item.truncated === true)
  return { attempts, truncated }
}

function cloneTaskRow(task, depth = 0) {
  if (!isRecord(task) || depth > 4) return undefined
  const holder = { ...task }
  if (Array.isArray(task.modelAttempts)) {
    const { attempts, truncated } = splitAttempts(task.modelAttempts)
    if (attempts.length > 0 || truncated) {
      holder.modelAttempts = [...attempts, ...(truncated ? [{ truncated: true }] : [])]
    } else {
      delete holder.modelAttempts
    }
  }
  if (Array.isArray(task.children) && depth < 4) {
    const children = task.children.map((child) => cloneTaskRow(child, depth + 1)).filter(Boolean)
    if (children.length > 0) holder.children = children
    else delete holder.children
  }
  return holder
}

function collectAttemptHolders(tasks, depth = 0, out = []) {
  for (const task of tasks) {
    if (!isRecord(task) || depth > 4) continue
    const { attempts, truncated } = splitAttempts(task.modelAttempts)
    if (Array.isArray(task.modelAttempts)) {
      out.push({ holder: task, original: attempts, kept: attempts.length, truncated })
    }
    if (Array.isArray(task.children)) collectAttemptHolders(task.children, depth + 1, out)
  }
  return out
}

function installAttemptLimit(entry, limit) {
  const kept = Math.max(0, Math.min(limit, entry.original.length))
  const omit = entry.truncated || kept < entry.original.length
  if (kept === 0 && !omit) delete entry.holder.modelAttempts
  else entry.holder.modelAttempts = [...entry.original.slice(0, kept), ...(omit ? [{ truncated: true }] : [])]
}

function attemptArrayBytes(entry, kept) {
  const omit = entry.truncated || kept < entry.original.length
  const count = kept + (omit ? 1 : 0)
  if (count === 0) return 0
  return 2 + (count - 1) + entry.prefix[kept] + (omit ? TRUNCATED_MARKER_BYTES : 0)
}

function shrinkAttempts(payload, holders) {
  for (const entry of holders) installAttemptLimit(entry, entry.kept)
  const active = holders.filter((entry) => entry.kept > 1)
  if (active.length === 0) return
  for (const entry of active) {
    const prefix = [0]
    for (const item of entry.original) prefix.push(prefix[prefix.length - 1] + serializedBytes(item))
    entry.prefix = prefix
  }
  let bytes = frameBytes(payload)
  if (bytes <= MAX_FRAME_BYTES) return
  let cursor = active.length - 1
  while (bytes > MAX_FRAME_BYTES) {
    let reduced = false
    for (let step = 0; step < active.length; step++) {
      const position = (cursor - step + active.length) % active.length
      const entry = active[position]
      if (entry.kept <= 1) continue
      const before = attemptArrayBytes(entry, entry.kept)
      entry.kept -= 1
      installAttemptLimit(entry, entry.kept)
      bytes -= before - attemptArrayBytes(entry, entry.kept)
      cursor = position
      reduced = true
      break
    }
    if (!reduced) break
  }
}

function dropLastTaskNode(tasks, depth = 0) {
  if (!Array.isArray(tasks) || tasks.length === 0 || depth > 4) return false
  const last = tasks[tasks.length - 1]
  if (isRecord(last) && Array.isArray(last.children) && last.children.length > 0 && depth < 4) {
    if (dropLastTaskNode(last.children, depth + 1)) {
      if (last.children.length === 0) delete last.children
      return true
    }
  }
  tasks.pop()
  return true
}

function tooLargeReply(payload) {
  const fallback = { ...payload, ok: false, error: { code: 'too_large', message: 'reply exceeded frame budget' } }
  delete fallback.data
  return frameBytes(fallback) <= MAX_FRAME_BYTES ? fallback : null
}

function fitFramePayload(payload) {
  if (frameBytes(payload) <= MAX_FRAME_BYTES) return payload
  if (payload.type === 'reply' && payload.ok === true && isRecord(payload.data) && Array.isArray(payload.data.tasks)) {
    const candidate = JSON.parse(JSON.stringify(payload))
    const data = candidate.data
    data.tasks = data.tasks.map((task) => cloneTaskRow(task)).filter(Boolean)
    shrinkAttempts(candidate, collectAttemptHolders(data.tasks))
    while (frameBytes(candidate) > MAX_FRAME_BYTES && Array.isArray(data.deliveries) && data.deliveries.length > 0) {
      data.deliveries.pop()
      data.complete = false
    }
    while (frameBytes(candidate) > MAX_FRAME_BYTES && data.tasks.length > 0) {
      dropLastTaskNode(data.tasks)
      data.complete = false
    }
    if (frameBytes(candidate) <= MAX_FRAME_BYTES) return candidate
    const fallback = { ...candidate, data: { ...data, tasks: [], deliveries: [], complete: false } }
    return frameBytes(fallback) <= MAX_FRAME_BYTES ? fallback : tooLargeReply(payload)
  }
  if (payload.type === 'task' && isRecord(payload.task)) {
    const candidate = JSON.parse(JSON.stringify(payload))
    shrinkAttempts(candidate, collectAttemptHolders([candidate.task]))
    if (frameBytes(candidate) <= MAX_FRAME_BYTES) return candidate
    for (const field of ['displayTitle', 'agentName', 'label']) {
      candidate.task[field] = ''
      if (frameBytes(candidate) <= MAX_FRAME_BYTES) return candidate
    }
    return null
  }
  if (payload.type === 'delivery' && isRecord(payload.delivery)) {
    const candidate = JSON.parse(JSON.stringify(payload))
    delete candidate.delivery.receiptId
    if (frameBytes(candidate) > MAX_FRAME_BYTES) delete candidate.delivery.nativeTurnId
    return frameBytes(candidate) <= MAX_FRAME_BYTES ? candidate : null
  }
  if (payload.type === 'reply') return tooLargeReply(payload)
  return null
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
      const fitted = fitFramePayload(payload)
      if (!fitted) return
      const serialized = JSON.stringify(fitted)
      if (Buffer.byteLength(serialized, 'utf8') > MAX_FRAME_BYTES) return
      ui.setStatus(STATUS_KEY, serialized)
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
    if (!isRecord(data)) return { ...capabilities, stopAttempt: false }
    const advertised = isRecord(data.capabilities) ? data.capabilities : {}
    const versioned = (value) => isRecord(value) && value.version === 1
    return {
      snapshot: versioned(advertised.snapshot),
      inspect: versioned(advertised.inspect),
      resultDelivery: versioned(advertised.resultDelivery),
      // `stop` is already a v1 method; per-task canStop still gates it in the host.
      stop: advertised.stop === true,
      stopAttempt: data.version === 1 && advertised.stop === true && versioned(advertised.stopAttempt),
      status: advertised.status === true,
      hostDelivery: advertised.hostDelivery === true,
      liveness: Boolean(registry),
      methods: Array.isArray(data.methods)
        ? data.methods.filter((method) => typeof method === 'string').slice(0, 32).map((method) => text(method, 64))
        : []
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
    const scopeId = isRecord(params) ? identityId(params.id) : undefined
    if (isRecord(params) && params.id !== undefined && !scopeId) {
      return { ok: false, error: { code: 'invalid_params', message: 'invalid task scope' } }
    }
    const reply = await busRequest('snapshot', scopeId ? { id: scopeId } : {})
    if (!reply.ok) return reply
    const data = isRecord(reply.data) ? reply.data : {}
    if (!matchesSession(data.sessionId, sessionId, sessionFile)) {
      return { ok: false, error: { code: 'session_mismatch', message: 'snapshot belongs to another session' } }
    }
    const rawTasks = Array.isArray(data.tasks) ? data.tasks : []
    const tasks = []
    const foreignScope = !scopeId && data.scope !== undefined &&
      (data.scope?.kind !== 'session' || data.scope.id !== undefined || data.scope.runId !== undefined)
    let truncated = !Array.isArray(data.tasks) || data.truncated === true || foreignScope ||
      !Number.isSafeInteger(data.revision) || data.revision < 0
    if (scopeId) {
      // A single-task query describes runs and child identities matched by that id. Scan the raw
      // snapshot before applying per-snapshot caps, and retain only the matching subtree (plus its
      // ancestor chain) so a row beyond the session prefix is still recoverable without leaks.
      for (const raw of rawTasks) {
        const entry = normalizeTaskNode(raw, 0, scopeId)
        if (!entry) continue
        if (entry.truncated || entry.lost) truncated = true
        if (!entry.matched || !entry.task) continue
        if (tasks.length >= MAX_TASKS) { truncated = true; continue }
        tasks.push(entry.task)
      }
    } else {
      const limit = Math.min(rawTasks.length, MAX_TASKS)
      for (let i = 0; i < limit; i++) {
        const entry = normalizeTaskNode(rawTasks[i], 0, undefined)
        if (!entry || !entry.task) { truncated = true; continue }
        if (entry.truncated) truncated = true
        tasks.push(entry.task)
      }
      if (rawTasks.length > MAX_TASKS) truncated = true
    }
    const rawDeliveries = Array.isArray(data.deliveries) ? data.deliveries : []
    const normalizedDeliveries = scopeId ? [] : rawDeliveries
      .map((delivery) => normalizeDelivery(delivery, sessionId, sessionFile))
      .filter(Boolean)
    if (!scopeId && normalizedDeliveries.length !== rawDeliveries.length) truncated = true
    return {
      ok: true,
      data: {
        sessionId,
        instanceId,
        scope: scopeId ? { kind: 'task', id: scopeId } : { kind: 'session' },
        revision: finite(data.revision) ? Math.trunc(data.revision) : 0,
        complete: data.complete === true && !truncated && (!scopeId || tasks.length > 0),
        tasks,
        deliveries: scopeId ? [] : normalizedDeliveries
      }
    }
  }

  const inspectTask = async (params) => {
    if (!capabilities.inspect) {
      return { ok: false, error: { code: 'unsupported', message: 'inspect capability is not advertised' } }
    }
    const id = identityId(params?.id)
    const childId = identityId(params?.childId)
    if (!id || (params?.childId !== undefined && !childId)) {
      return { ok: false, error: { code: 'invalid_params', message: 'invalid inspection target' } }
    }
    const lines = isRecord(params) && finite(params.lines) ? Math.min(400, Math.trunc(params.lines)) : undefined
    return busRequest('inspect', { id, ...(childId ? { childId } : {}), ...(lines ? { lines } : {}) })
  }

  const stopTask = async (request) => {
    const params = request.params
    const id = identityId(params?.id)
    if (!id || params.id !== id) return { ok: false, error: { code: 'invalid_params', message: 'stop requires an id' } }
    const scoped = params.attemptId !== undefined
    const attemptId = identityId(params.attemptId)
    if (scoped && (!attemptId || attemptId !== params.attemptId || attemptId === id)) {
      return { ok: false, error: { code: 'invalid_params', message: 'invalid stop attempt' } }
    }
    // A reload can consume a file queued for the previous instance. Do not downgrade a
    // request if the extension or its negotiated selector changed before this read.
    if ((scoped || request.instanceId !== undefined) && request.instanceId !== instanceId ||
        (scoped || request.sessionId !== undefined) && request.sessionId !== sessionId ||
        scoped !== (capabilities.stopAttempt === true)) {
      return { ok: false, error: { code: 'invalid_state', message: 'stop target changed' } }
    }
    return busRequest('stop', { id, ...(scoped ? { attemptId } : {}) })
  }

  const trackLiveTask = (runId, attemptId, state) => {
    const nextState = (current, next) =>
      current !== undefined && TERMINAL_TASK_STATES.has(current) && !TERMINAL_TASK_STATES.has(next)
        ? current : next
    if (attemptId) {
      const exactKey = `${runId}\u0000${attemptId}`
      const existing = liveTasks.get(exactKey)
      liveTasks.set(exactKey, { runId, state: nextState(existing?.state, state) })
      // An exact identity supersedes only the unconfirmed run-level entry, never another attempt.
      liveTasks.delete(runId)
      return
    }
    // Without an attempt id a run-level event cannot prove which attempt it describes. Once a
    // confirmed attempt exists, ignore late or historical bare events instead of rewriting it.
    if ([...liveTasks.entries()].some(([key, task]) => key !== runId && task.runId === runId)) return
    const existing = liveTasks.get(runId)
    liveTasks.set(runId, { runId, state: nextState(existing?.state, state) })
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
      !TERMINAL_TASK_STATES.has(task.state)).length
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
        return stopTask(request)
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
        const identity = taskIdentity(raw, raw.runId ?? raw.id ?? raw.asyncId, raw.parentWorkflowRunId)
        if (!identity) return
        const { runId, attemptId } = identity
        const state = safeState(raw.state ?? raw.status) ??
          (phase === 'started' ? 'running' : phase === 'complete' ? 'complete' : undefined)
        if (!state) return
        const mode = typeof raw.mode === 'string' && ALL_KINDS.has(raw.mode) ? raw.mode : undefined
        trackLiveTask(runId, attemptId, state)
        const modelAttempts = normalizeModelAttempts(raw.modelAttempts)
        emitFrame({
          type: 'task',
          event: phase,
          task: {
            ...identity,
            attemptId: attemptId || runId,
            ...(mode !== undefined ? { kind: mode } : {}),
            state,
            ...(titledByProtocol(raw) ? {} : { label: text(raw.agent) || text(raw.label) || runId.slice(0, 64) }),
            ...protocolTitleFields(raw),
            ...(modelAttempts ? { modelAttempts } : {})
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
