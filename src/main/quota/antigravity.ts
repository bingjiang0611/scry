import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import type { QuotaContext } from './context'
import { quotaResult, record, shortName } from './windows'

const run = promisify(execFile)

function parseBucket(group: string, bucket: Record<string, unknown>): QuotaWindow | undefined {
  // A disabled five-hour bucket can still report a positive fraction after weekly exhaustion.
  if (bucket.disabled === true) return
  const period = bucket.window === 'weekly' ? '7 天' : bucket.window === '5h' ? '5 小时' : shortName(bucket.name)
  if (!period) return
  const label = [group === 'All Models' ? '' : group, period].filter(Boolean).join(' · ')
  const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
  const window = { label, ...(reset > 0 ? { resetAt: reset } : {}) }
  const fraction = bucket.remaining_fraction
  if (typeof fraction === 'number' && fraction >= 0 && fraction <= 1) {
    return { ...window, remainingPercent: fraction * 100 }
  }
  const count = bucket.remaining_count
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
    return { ...window, remaining: count, unit: '次' }
  }
}

function antigravityUsage(output: unknown): QuotaResult {
  const payload = record(output)
  const command = record(payload.command)
  const groups = record(command.data).groups
  if (payload.status !== 'SUCCESS' || command.name !== 'usage' || !Array.isArray(groups)) {
    return { status: 'unavailable', reason: 'Antigravity 未返回有效的账号额度，请检查登录状态。' }
  }
  const windows: (QuotaWindow | undefined)[] = []
  for (const item of groups) {
    const { name: rawName, buckets } = record(item)
    const name = shortName(rawName)
    if (!name || !Array.isArray(buckets) || !buckets.length) {
      windows.push(undefined)
      continue
    }
    const group = name === 'Gemini Models' ? 'Gemini' : name === 'Claude and GPT models' ? 'Claude / GPT' : name
    for (const bucket of buckets) {
      if (windows.length >= 64) return quotaResult('agy usage --json', [...windows, undefined])
      windows.push(parseBucket(group, record(bucket)))
    }
  }
  return quotaResult('agy usage --json', windows)
}

export async function readAntigravityQuota(ctx: QuotaContext): Promise<QuotaResult> {
  if (!ctx.executable) return { status: 'unavailable', reason: '未找到 Antigravity CLI。' }
  const cwd = await mkdtemp(join(tmpdir(), 'scry-agy-quota-'))
  const options = { cwd, env: ctx.env, signal: ctx.signal, maxBuffer: 256 * 1024, timeout: 10_000 }
  try {
    // Check the subcommand before passing "usage" to older CLIs that accept positional prompts.
    const help = await run(ctx.executable, ['help', 'usage'], options)
    const usage = help.stdout + help.stderr
    if (!/\bagy usage\b/.test(usage) || !/--json\b/.test(usage)) {
      return { status: 'unavailable', reason: '请更新至 Antigravity CLI 1.5.22 或更高版本。' }
    }
    const { stdout } = await run(ctx.executable, ['usage', '--json'], options)
    return antigravityUsage(JSON.parse(stdout))
  } catch {
    return { status: 'unavailable', reason: '无法读取 Antigravity 额度，请在终端检查 agy usage 和登录状态。' }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
