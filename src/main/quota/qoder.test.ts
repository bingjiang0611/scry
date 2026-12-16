import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { readQoderQuota } from './qoder'

// Use the real SDK daemon with a local transport peer: no session, no model turn, no MCP.
async function readUsage(usage: unknown) {
  const home = await mkdtemp(join(tmpdir(), 'scry-qoder-usage-'))
  const executable = join(home, 'qodercli')
  const bundle = join(home, 'qodercli.js')
  const log = join(home, 'events')
  try {
    await symlink(bundle, executable)
    await writeFile(bundle, `
      const fs = require('node:fs')
      const log = ${JSON.stringify(log)}
      fs.writeFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n')
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const frame = JSON.parse(line)
        const type = frame.request?.type
        fs.appendFileSync(log, JSON.stringify([frame.type, type]) + '\\n')
        let response
        if (type === 'daemon.initialize') {
          if (frame.request.auth?.type !== 'qodercli' || frame.request.daemon_protocol_version !== 2) process.exit(1)
          response = {
            daemon_protocol_version: 2,
            daemon_version: '1.1.113',
            capabilities: ['multi_session_v2', 'session_delete_v1', 'daemon_queries_v1', 'daemon_mcp_v1']
          }
        } else if (type === 'daemon.account_info') {
          response = { account: { subscriptionType: 'Pro', email: 'private@example.com' } }
        } else {
          response = { usage: ${JSON.stringify(usage)}, session: { total_credits: 1111, model_usage: {} } }
        }
        console.log(JSON.stringify({
          type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response }
        }))
      })
    `)
    const result = await readQoderQuota({
      home, executable, env: { HOME: home, PATH: process.env.PATH }, signal: AbortSignal.timeout(3_000)
    })
    const [args, ...requests] = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    // A quota read is a bare daemon: no session, no model, no MCP config on the argv.
    expect(args).toEqual(['--sdk'])
    const methods = ['daemon.initialize', 'daemon.get_usage_info', 'daemon.account_info', 'daemon.shutdown']
    expect(requests).toEqual(methods.map(type => ['control_request', type]))
    return result
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

it('shows independent Qoder balances without leaking account data or mistaking expiration for reset', async () => {
  const result = await readUsage({
    userId: 'private', expiresAt: 2_100_000_000,
    userQuota: { remaining: 0, total: 2000, unit: 'credits' },
    addOnQuota: { remaining: 75.5, total: 100 },
    orgResourcePackage: { cap: 200, used: 100, available: true }
  })
  expect(result).toMatchObject({ status: 'available', plan: 'Pro', windows: [
    { label: '个人额度', remaining: 0, total: 2000, remainingPercent: 0 },
    { label: '加购包', remaining: 75.5, remainingPercent: 75.5 },
    { label: '组织资源包', remaining: 100, remainingPercent: 50 }
  ] })
  expect(JSON.stringify(result)).not.toMatch(/private|resetAt|1111/)
})

it('marks an unrecognized dedicated Qoder package as partial', async () => {
  expect(await readUsage({ userQuota: { remaining: 8 }, dedicatedResourcePackages: [{ id: 'private' }] }))
    .toMatchObject({ status: 'partial', windows: [{ remaining: 8 }] })
})

it('does not infer an account balance from session credits alone', async () => {
  expect(await readUsage(null)).toMatchObject({ status: 'unavailable' })
})

it('discards non-numeric or invalid amounts in v2 control messages', async () => {
  const result = await readUsage({ userQuota: { total: '100', used: '1' }, addOnQuota: { remaining: '0' } })
  expect(result.status).toBe('unavailable')
})

it('keeps a raw Qoder balance with no denominator and omits malformed windows', async () => {
  const result = await readUsage({ userQuota: { remaining: 42 }, addOnQuota: { remaining: -3 } })
  expect(result).toMatchObject({ status: 'partial', windows: [{ remaining: 42 }] })
  expect(JSON.stringify(result)).not.toContain('remainingPercent')
})

it('closes a stalled Qoder SDK daemon peer on cancellation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'scry-qoder-abort-'))
  const executable = join(home, 'qodercli.js')
  const ready = join(home, 'ready')
  const controller = new AbortController()
  try {
    await writeFile(executable, `
      const fs = require('node:fs')
      // Answer the daemon handshake, then stall the quota read: only cancel can end it.
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const frame = JSON.parse(line)
        if (frame.request?.type === 'daemon.shutdown') process.exit(0)
        if (frame.request?.type !== 'daemon.initialize') return
        fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify([process.pid, process.cwd()]))
        console.log(JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: {
              daemon_protocol_version: 2,
              daemon_version: '1.1.113',
              capabilities: ['multi_session_v2', 'session_delete_v1', 'daemon_queries_v1', 'daemon_mcp_v1']
            }
          }
        }))
      })
    `)
    const result = readQoderQuota({
      home, executable, env: { HOME: home, PATH: process.env.PATH }, signal: controller.signal
    })
    const [pid] = await vi.waitFor(async () => JSON.parse(await readFile(ready, 'utf8')))
    controller.abort()
    expect(await result).toMatchObject({ status: 'unavailable' })
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  } finally {
    controller.abort()
    await rm(home, { recursive: true, force: true })
  }
})
