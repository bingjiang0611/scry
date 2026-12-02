import { rm } from 'node:fs/promises'
import { readJson, writeJsonAtomic } from './io.js'

export const STOP_REQUEST_TTL_MS = 10_000
export const STOP_REQUEST_CLOCK_MARGIN_MS = 50
export const STOP_REQUEST_LAUNCHED_AT_ENV = 'SCRY_RECORDER_LAUNCHED_AT'

export function launchReference(env: NodeJS.ProcessEnv = process.env): number {
  const startedAt = Date.now() - process.uptime() * 1000
  const hint = Number(env[STOP_REQUEST_LAUNCHED_AT_ENV])
  return Number.isFinite(hint) && hint > 0 && hint < startedAt ? hint : startedAt
}

export interface DaemonStopRequest {
  schemaVersion: 1
  pid: number | null
  requestedAt: number
}

export function stopRequestPath(socketPath: string): string {
  return `${socketPath}.stop-request.json`
}

export async function requestDaemonStop(socketPath: string, pid: number | null): Promise<void> {
  await writeJsonAtomic(stopRequestPath(socketPath), { schemaVersion: 1, pid, requestedAt: Date.now() }, { sync: false })
}

export async function pendingStopRequest(socketPath: string): Promise<DaemonStopRequest | null> {
  const request = await readJson<DaemonStopRequest>(stopRequestPath(socketPath))
  if (!request || request.schemaVersion !== 1 || !Number.isFinite(request.requestedAt)) return null
  if (Date.now() - request.requestedAt > STOP_REQUEST_TTL_MS) return null
  if (request.pid !== null && !Number.isInteger(request.pid)) return null
  return request
}

export async function claimStopRequest(socketPath: string, sinceMs: number): Promise<boolean> {
  const request = await pendingStopRequest(socketPath)
  if (!request) {
    await rm(stopRequestPath(socketPath), { force: true })
    return false
  }
  await rm(stopRequestPath(socketPath), { force: true })
  return request.requestedAt + STOP_REQUEST_CLOCK_MARGIN_MS >= sinceMs
}

export async function consumeStopRequest(socketPath: string, pid: number, sinceMs: number): Promise<boolean> {
  const request = await pendingStopRequest(socketPath)
  if (!request) return false
  if (request.pid !== null && request.pid !== pid) return false
  return claimStopRequest(socketPath, sinceMs)
}

export async function clearStopRequest(socketPath: string): Promise<void> {
  await rm(stopRequestPath(socketPath), { force: true })
}