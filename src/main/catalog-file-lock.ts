import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

/**
 * A catalog file written by more than one process (the App and the daemon) is read, changed and written
 * back as a whole. Without a lock shared by both processes, one of them writes back a snapshot that
 * misses the row the other just added. The lock is a sibling file created with O_EXCL; it is re-entrant
 * within a process, and a lock whose owner is gone or that outlived any plausible write is taken over.
 */
export interface FileLockOptions {
  timeoutMs?: number
  staleMs?: number
  now?: () => number
  sleep?: (ms: number) => void
  ownerAlive?: (pid: number) => boolean
}

const UNREADABLE_GRACE_MS = 1_000
const held = new Map<string, { token: string; depth: number }>()
const sleeper = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms)
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readOwner(lockPath: string): { pid?: number; token?: string } | undefined {
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; token?: string }
  } catch {
    return undefined
  }
}

function lockAge(lockPath: string, now: number): number | undefined {
  try {
    return now - statSync(lockPath).mtimeMs
  } catch {
    return undefined
  }
}

function tryCreate(lockPath: string, token: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(lockPath, 'wx', 0o600)
    writeSync(fd, JSON.stringify({ pid: process.pid, token }))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function removeIfOwnedBy(lockPath: string, token: string | undefined): void {
  const owner = readOwner(lockPath)
  if (token === undefined ? owner?.token !== undefined : owner?.token !== token) return
  try { unlinkSync(lockPath) } catch { /* already gone */ }
}

export function withFileLock<T>(file: string, run: () => T, options: FileLockOptions = {}): T {
  const lockPath = `${file}.lock`
  const mine = held.get(lockPath)
  if (mine) {
    mine.depth += 1
    try { return run() } finally { mine.depth -= 1 }
  }
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? sleepSync
  const ownerAlive = options.ownerAlive ?? processAlive
  const timeoutMs = options.timeoutMs ?? 5_000
  const staleMs = options.staleMs ?? 30_000
  const token = randomUUID()
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = now() + timeoutMs
  let pause = 1
  while (!tryCreate(lockPath, token)) {
    const owner = readOwner(lockPath)
    const age = lockAge(lockPath, now())
    if (now() >= deadline) {
      throw new Error(`catalog_lock_timeout: ${lockPath} owner=${owner?.pid ?? 'unreadable'} age=${age === undefined ? 'gone' : Math.round(age)}ms`)
    }
    const abandoned = owner?.pid !== undefined
      ? owner.pid === process.pid || !ownerAlive(owner.pid)
      : age !== undefined && age > UNREADABLE_GRACE_MS
    if (abandoned || (age !== undefined && age > staleMs)) {
      removeIfOwnedBy(lockPath, owner?.token)
      continue
    }
    sleep(pause)
    pause = Math.min(pause * 2, 20)
  }
  held.set(lockPath, { token, depth: 1 })
  try {
    return run()
  } finally {
    held.delete(lockPath)
    removeIfOwnedBy(lockPath, token)
  }
}
