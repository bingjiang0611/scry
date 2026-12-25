import type { FleetPushKind } from './fleet-push-types'

// Background notification delivery is deliberately bounded: a slow APNs
// transport must never hold scheduler work or grow an unbounded queue. Each
// notification has one total time budget from enqueue to settlement and an
// AbortSignal propagated to notify; a timed-out or dropped delivery is reported
// once with a controlled code and never retried.
export const FLEET_PUSH_DELIVERY_MAX_CONCURRENT = 1
export const FLEET_PUSH_DELIVERY_MAX_PENDING = 8
export const FLEET_PUSH_DELIVERY_TIMEOUT_MS = 15_000

export interface FleetPushDeliveryContext {
  signal: AbortSignal
  deadlineAt: number
}

export interface FleetPushDeliveryQueueOptions {
  notify: (kind: FleetPushKind, context: FleetPushDeliveryContext) => Promise<unknown> | unknown
  onError: (error: unknown, context: string) => void
  maxConcurrent?: number
  maxPending?: number
  timeoutMs?: number
  now?: () => number
}

export interface FleetPushDeliverySnapshot {
  queued: number
  inFlight: number
  completed: number
  failed: number
  timedOut: number
  dropped: number
}

export interface FleetPushDeliveryQueue {
  enqueue(kind: FleetPushKind): boolean
  status(): FleetPushDeliverySnapshot
  close(): void
}

export function emptyFleetPushDeliverySnapshot(): FleetPushDeliverySnapshot {
  return { queued: 0, inFlight: 0, completed: 0, failed: 0, timedOut: 0, dropped: 0 }
}

interface PendingDelivery {
  kind: FleetPushKind
  deadlineAt: number
  controller: AbortController
}

const CONTROLLED_ERROR_CODES = new Set([
  'fleet_push_disabled',
  'device_not_authorized',
  'invalid_push_token',
  'binding_capacity_exceeded',
  'fleet_push_store_failed',
  'fleet_push_delivery_failed',
  'fleet_push_delivery_partial',
  'fleet_push_delivery_timeout',
  'fleet_push_delivery_closed',
  'fleet_push_delivery_queue_full'
])

function controlledDeliveryError(error: unknown, fallback: string): Error {
  const code = error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
  return new Error(CONTROLLED_ERROR_CODES.has(code) ? code : fallback)
}

function pushFailureStatus(result: unknown): Error | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const status = (result as { status?: unknown }).status
  if (status === 'failed') return new Error('fleet_push_delivery_failed')
  if (status === 'partial') return new Error('fleet_push_delivery_partial')
  return null
}

export function createFleetPushDeliveryQueue(options: FleetPushDeliveryQueueOptions): FleetPushDeliveryQueue {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? FLEET_PUSH_DELIVERY_MAX_CONCURRENT))
  const maxPending = Math.max(0, Math.floor(options.maxPending ?? FLEET_PUSH_DELIVERY_MAX_PENDING))
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? FLEET_PUSH_DELIVERY_TIMEOUT_MS))
  const now = options.now ?? Date.now
  const pending: PendingDelivery[] = []
  const active = new Set<() => void>()
  const counts = { completed: 0, failed: 0, timedOut: 0, dropped: 0 }
  let closed = false
  // Timers can fire slightly before the wall clock reaches the scheduled
  // deadline. Remember the furthest deadline already observed as elapsed so
  // drain expires same-deadline queued items without cancelling later ones.
  let expiredThrough = -Infinity
  const isExpired = (deadlineAt: number): boolean => deadlineAt <= Math.max(now(), expiredThrough)

  const report = (error: unknown, context: string): void => {
    try { options.onError(error, context) } catch { /* reporting must not break delivery */ }
  }

  const drain = (): void => {
    if (closed) return
    while (active.size < maxConcurrent && pending.length > 0) {
      const item = pending.shift() as PendingDelivery
      if (isExpired(item.deadlineAt)) {
        item.controller.abort()
        counts.timedOut += 1
        counts.failed += 1
        report(new Error('fleet_push_delivery_timeout'), 'fleetPush.delivery')
        continue
      }
      start(item)
    }
  }

  const start = (item: PendingDelivery): void => {
    const controller = item.controller
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: unknown, timedOut = false): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      active.delete(abort)
      if (timedOut) counts.timedOut += 1
      if (error !== undefined) {
        counts.failed += 1
        report(error, 'fleetPush.delivery')
      } else {
        counts.completed += 1
      }
      drain()
    }
    const abort = (): void => {
      controller.abort()
      finish(new Error('fleet_push_delivery_closed'))
    }
    active.add(abort)
    const remaining = Math.max(1, item.deadlineAt - now())
    timer = setTimeout(() => {
      expiredThrough = Math.max(expiredThrough, item.deadlineAt)
      controller.abort()
      finish(new Error('fleet_push_delivery_timeout'), true)
    }, remaining)
    // Defer the call so a synchronous throw from notify becomes a normal
    // failure path, and skip the call entirely if close/timeout happened before
    // this microtask ran.
    Promise.resolve()
      .then(() => {
        if (settled || controller.signal.aborted) return undefined
        if (isExpired(item.deadlineAt)) {
          expiredThrough = Math.max(expiredThrough, item.deadlineAt)
          controller.abort()
          finish(new Error('fleet_push_delivery_timeout'), true)
          return undefined
        }
        return options.notify(item.kind, { signal: controller.signal, deadlineAt: item.deadlineAt })
      })
      .then((result) => {
        const failure = pushFailureStatus(result)
        if (failure !== null) finish(failure)
        else finish()
      }, (error) => {
        finish(controlledDeliveryError(error, 'fleet_push_delivery_failed'))
      })
  }

  const enqueue = (kind: FleetPushKind): boolean => {
    if (closed) {
      counts.dropped += 1
      return false
    }
    if (pending.length >= maxPending && active.size >= maxConcurrent) {
      counts.dropped += 1
      report(new Error('fleet_push_delivery_queue_full'), 'fleetPush.dropped')
      return false
    }
    pending.push({ kind, deadlineAt: now() + timeoutMs, controller: new AbortController() })
    drain()
    return true
  }

  const close = (): void => {
    if (closed) return
    closed = true
    for (const item of pending) item.controller.abort()
    counts.dropped += pending.length
    pending.length = 0
    for (const abort of [...active]) abort()
  }

  return {
    enqueue,
    close,
    status: () => ({
      queued: pending.length,
      inFlight: active.size,
      ...counts
    })
  }
}
