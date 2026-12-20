import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer } from 'node:net'
import { createOpencodeClient, type OpencodeClient } from '@opencode-ai/sdk/v2'
import type { Dispatcher } from 'undici'
import { createOpenCodeV2Client } from './opencode-v2'

export const OPEN_CODE_LONG_REQUEST_TIMEOUTS = {
  headersTimeout: 0,
  bodyTimeout: 0
} as const

const LONG_REQUEST_PATH = /^\/session\/[^/]+\/(?:command|message)$/

export function createOpenCodeFetch(
  dispatcher: Dispatcher,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): typeof globalThis.fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const longRunning = request.method === 'POST' && LONG_REQUEST_PATH.test(new URL(request.url).pathname)
    return longRunning
      ? fetchImpl(request, { dispatcher } as unknown as RequestInit)
      : fetchImpl(input, init)
  }
}

export function openCodeServerAuthorization(serverPassword: string): string {
  return `Basic ${Buffer.from(`opencode:${serverPassword}`).toString('base64')}`
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

async function probeOpenCodeJson(
  url: string,
  authorization: string,
  timeoutMs: number
): Promise<Record<string, unknown> | undefined> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      headers: { Authorization: authorization },
      signal: controller.signal
    })
    if (!response.ok) return undefined
    const text = await response.text()
    if (!text.trimStart().startsWith('{')) return undefined
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
  }
}

export async function waitForOpenCodeHealth(
  url: string,
  authorization: string,
  child: ChildProcessWithoutNullStreams,
  startupError: () => Error | undefined
): Promise<'v1' | 'v2'> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const spawnError = startupError()
    if (spawnError) throw spawnError
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`OpenCode server exited (${child.exitCode ?? child.signalCode ?? 'unknown'})`)
    }
    const health = await probeOpenCodeJson(`${url}/global/health`, authorization, 500)
    if (health) return 'v1'
    const info = await probeOpenCodeJson(`${url}/api/info`, authorization, 500)
    if (info && typeof info.version === 'string') {
      const major = Number(info.version.split('.')[0])
      if (Number.isFinite(major) && major >= 2) return 'v2'
      return 'v1'
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('OpenCode server 启动超时：本地健康检查在 10 秒内未就绪')
}

export function createOpenCodeServerClient(
  apiVersion: 'v1' | 'v2', url: string, cwd: string, authorization: string, dispatcher: Dispatcher
): OpencodeClient {
  const options = { baseUrl: url, directory: cwd, headers: { Authorization: authorization }, fetch: createOpenCodeFetch(dispatcher) }
  return apiVersion === 'v2' ? createOpenCodeV2Client(options) : createOpencodeClient(options)
}
