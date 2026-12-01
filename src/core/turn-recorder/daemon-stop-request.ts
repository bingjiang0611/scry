import { rm } from 'node:fs/promises'
import { readJson, writeJsonAtomic } from './io.js'

export const STOP_REQUEST_TTL_MS = 10_000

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

export async function consumeStopRequest(socketPath: string, pid: number): Promise<boolean> {
  const request = await pendingStopRequest(socketPath)
  if (!request) return false
  if (request.pid !== null && request.pid !== pid) return false
  await rm(stopRequestPath(socketPath), { force: true })
  return true
}

export async function clearStopRequest(socketPath: string): Promise<void> {
  await rm(stopRequestPath(socketPath), { force: true })
}