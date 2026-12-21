import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fetch, Response } from 'undici'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readOpenCodeQuota } from './opencode'
import type { QuotaContext } from './context'

let ctx: QuotaContext
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch: vi.fn() }))
const request = vi.mocked(fetch)
const login = { type: 'oauth', access: 'test-token', accountId: 'workspace-id' }
const go = { type: 'api', key: 'oc_sk_test-token' }

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'scry-quotas-'))
  ctx = { home, env: { HOME: home }, signal: AbortSignal.timeout(3000) }
  request.mockReset()
})

afterEach(async () => {
  await rm(ctx.home, { force: true, recursive: true })
})

async function auth(dir: string, value: unknown) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'auth.json'), JSON.stringify(value))
}

it('labels each connected OpenCode backend independently', async () => {
  ctx.env.XDG_DATA_HOME = join(ctx.home, 'data')
  await auth(join(ctx.env.XDG_DATA_HOME, 'opencode'), { openai: login, 'opencode-go': go })
  request.mockImplementation(async url => String(url).includes('chatgpt.com')
    ? Response.json({ plan_type: 'plus', account_id: login.accountId, rate_limit: {
        primary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 2_000_000_000 }
      } })
    : Response.json({ usage: { rolling: { percent: 100 }, weekly: { percent: 0, resetsAt: '2030-01-01T00:00:00Z' } } }))
  const result = await readOpenCodeQuota(ctx)
  expect(result).toMatchObject({ status: 'available', windows: [
    { label: 'Codex · 7 天', remainingPercent: 70, resetAt: 2_000_000_000_000 },
    { label: 'OpenCode Go · 5 小时', remainingPercent: 0 },
    { label: 'OpenCode Go · 7 天', remainingPercent: 100, resetAt: Date.UTC(2030, 0, 1) }
  ] })
  expect(request).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/usage', expect.objectContaining({
    redirect: 'error', signal: ctx.signal, headers: expect.objectContaining({ 'ChatGPT-Account-Id': login.accountId })
  }))
  expect(request).toHaveBeenCalledWith('https://opencode.ai/inference/go/v1/usage', expect.objectContaining({ redirect: 'error' }))
  expect(JSON.stringify(result)).not.toMatch(/test-token|workspace-id/)
})

it('applies OpenCode env overrides before querying and keeps a successful backend on partial failure', async () => {
  ctx.env.XDG_DATA_HOME = join(ctx.home, 'data')
  await auth(join(ctx.env.XDG_DATA_HOME, 'opencode'), { openai: login, 'opencode-go': go })
  ctx.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ openai: { ...login, access: 'current-token' } })
  request.mockImplementation(async url => String(url).includes('chatgpt.com')
    ? new Response('sensitive error', { status: 401 }) : Response.json({ usage: { monthly: { percent: 30 } } }))
  const result = await readOpenCodeQuota(ctx)
  expect(request).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/usage', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer current-token' })
  }))
  expect(result).toMatchObject({ status: 'partial', windows: [{ label: 'OpenCode Go · 每月', remainingPercent: 70 }] })
  expect(JSON.stringify(result)).not.toMatch(/sensitive|token/)
})

it('never borrows a standalone login, executes a helper or forwards a custom gateway key', async () => {
  await auth(join(ctx.home, '.codex'), { tokens: { access_token: 'unrelated' } })
  ctx.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ openai: login })
  ctx.env.OPENAI_BASE_URL = 'https://private.invalid'
  expect((await readOpenCodeQuota(ctx)).status).toBe('unavailable')
  expect(request).not.toHaveBeenCalled()
})

it('rejects quota for a different workspace and oversized responses', async () => {
  ctx.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ openai: login, 'opencode-go': go })
  request.mockImplementation(async url => String(url).includes('chatgpt.com')
    ? Response.json({ account_id: 'different', rate_limit: { primary_window: { used_percent: 1 } } })
    : Response.json({ usage: { monthly: { percent: 15 } }, noise: 'x'.repeat(1_048_576) }))
  expect((await readOpenCodeQuota(ctx)).status).toBe('unavailable')
})

it('queries only explicitly configured Go accounts and reports unsupported backends as partial', async () => {
  ctx.env.OPENCODE_API_KEY = 'oc_personal_test'
  expect((await readOpenCodeQuota(ctx)).status).toBe('unavailable')
  expect(request).not.toHaveBeenCalled()
  ctx.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ 'opencode-go': go, custom: { type: 'api', key: 'sk-unrelated' } })
  request.mockResolvedValueOnce(Response.json({ usage: { monthly: { percent: 88 } } }))
  expect(await readOpenCodeQuota(ctx)).toMatchObject({ status: 'partial', windows: [{ remainingPercent: 12 }] })
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('https://opencode.ai/inference/go/v1/usage', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer ' + go.key })
  }))
})

it('supports sk- credentials scoped to Go and the login shell proxy', async () => {
  ctx.env.HTTPS_PROXY = 'http://localhost:9999'
  ctx.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ 'opencode-go': { type: 'api', key: 'sk-test' } })
  request.mockResolvedValueOnce(Response.json({ usage: { weekly: { percent: 25 } } }))
  expect(await readOpenCodeQuota(ctx)).toMatchObject({ status: 'available', windows: [{ remainingPercent: 75 }] })
  expect(request).toHaveBeenCalledWith('https://opencode.ai/inference/go/v1/usage', expect.objectContaining({
    dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }),
    headers: expect.objectContaining({ Authorization: 'Bearer sk-test' })
  }))
})
