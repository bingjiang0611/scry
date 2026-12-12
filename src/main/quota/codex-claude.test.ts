import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readClaudeQuota } from './claude'
import { readCodexQuota } from './codex'

async function probe(provider: 'claude' | 'codex', reply: unknown) {
  const home = await mkdtemp(join(tmpdir(), 'scry-quota-test-'))
  const executable = join(home, provider + '.js')
  const log = join(home, 'requests')
  try {
    await writeFile(join(home, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { access_token: 'fixture-access', account_id: 'fixture-id', refresh_token: 'private' }
    }))
    await writeFile(join(home, 'config.toml'), '[mcp_servers.untrusted]')
    await writeFile(executable, `#!${process.execPath}
      const fs = require('node:fs')
      const log = ${JSON.stringify(log)}
      const usage = ${JSON.stringify(reply)}
      const isolated = process.env.CODEX_HOME
      fs.writeFileSync(log, JSON.stringify({
        args: process.argv.slice(2), isolated,
        hasAuth: isolated && fs.existsSync(isolated + '/auth.json'),
        hasConfig: isolated && fs.existsSync(isolated + '/config.toml')
      }) + '\\n')
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const req = JSON.parse(line)
        const method = req.method ?? req.request?.subtype ?? req.type
        fs.appendFileSync(log, JSON.stringify(method === 'account/login/start' ? req.params : method) + '\\n')
        const response = method === 'initialize' ? {} : usage
        if (req.method === 'initialized') return
        console.log(JSON.stringify(req.method ? { id: req.id, result: response } : {
          type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response }
        }))
      })
    `, { mode: 0o700 })
    const read = provider === 'codex' ? readCodexQuota : readClaudeQuota
    const result = await read({
      home, executable, env: { HOME: home, PATH: process.env.PATH, CODEX_HOME: home }, signal: AbortSignal.timeout(3_000)
    })
    const [start, ...requests] = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    if (provider === 'codex') {
      expect(start).toMatchObject({ hasAuth: false, hasConfig: false })
      expect(requests).toEqual(['initialize', 'initialized', {
        type: 'chatgptAuthTokens', accessToken: 'fixture-access', chatgptAccountId: 'fixture-id'
      }, 'account/rateLimits/read'])
      await expect(readFile(join(start.isolated, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    } else {
      expect(start.args).toContain('--strict-mcp-config')
      expect(start.args).toContain('--no-session-persistence')
      expect(JSON.stringify(start.args)).toContain('disableAllHooks')
      expect(requests).toEqual(['initialize', 'get_usage'])
    }
    return result
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

it('reads distinct Codex buckets once, keeping zero and converting reset seconds to ms', async () => {
  const main = { planType: 'plus', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 } }
  const result = await probe('codex', {
    rateLimits: main, rateLimitsByLimitId: {
      codex: main, spark: { limitName: 'Spark', secondary: { usedPercent: 18, windowDurationMins: 10080 } }
    }
  })
  expect(result).toMatchObject({ status: 'available', plan: 'Plus', windows: [
    { label: '5 小时', remainingPercent: 0, resetAt: 2_000_000_000_000 },
    { label: 'Spark · 7 天', remainingPercent: 82 }
  ] })
})

it('shows a finite Codex monthly limit alone and ignores the unlimited sentinel', async () => {
  const individualLimit = { limit: '30.50', remainingPercent: 42, resetsAt: 2_000_000_000 }
  expect(await probe('codex', { rateLimits: { individualLimit } })).toMatchObject({
    status: 'available', windows: [{ label: '每月', remainingPercent: 42, resetAt: 2_000_000_000_000 }]
  })
  expect(await probe('codex', { rateLimits: {
    individualLimit: { ...individualLimit, limit: 'unlimited', remainingPercent: 100 }
  } })).toMatchObject({ status: 'unavailable' })
})

it('never substitutes Codex credit balance or an invalid percent for a quota window', async () => {
  expect(await probe('codex', {
    rateLimits: { primary: { usedPercent: -5 }, credits: { balance: '99' } }
  })).toMatchObject({ status: 'unavailable' })
})

it('projects only Claude plan limits, including named weekly limits, without sending a message', async () => {
  const result = await probe('claude', {
    subscription_type: 'max', rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 0, resets_at: null },
      seven_day: { utilization: 25.5, resets_at: '2030-01-01T00:00:00Z' },
      model_scoped: [{ display_name: 'Fable', utilization: 18 }]
    },
    behaviors: { private: 'private' }
  })
  expect(result).toMatchObject({ status: 'available', plan: 'Max', windows: [
    { label: '5 小时', remainingPercent: 100 },
    { label: '7 天', remainingPercent: 74.5, resetAt: Date.UTC(2030, 0, 1) },
    { label: 'Fable · 7 天', remainingPercent: 82 }
  ] })
  expect(JSON.stringify(result)).not.toContain('private')
})

it('does not turn missing Claude subscription data into full quota', async () => {
  expect(await probe('claude', { rate_limits_available: false, rate_limits: null })).toMatchObject({ status: 'unavailable' })
})
