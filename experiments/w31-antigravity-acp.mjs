// W31 round 2 · Antigravity ACP: record the exact session/new request shape for a run-scoped
// MCP server, with the credential redacted, and whether agy accepts it before or after login.
// Usage: node w31-antigravity-acp.mjs <evidenceDir>
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const evidence = process.argv[2]
if (!evidence) {
  console.error('usage: node w31-antigravity-acp.mjs <evidenceDir>')
  process.exit(2)
}
mkdirSync(evidence, { recursive: true })
const home = mkdtempSync(join(evidence, 'home-'))
const ws = mkdtempSync(join(evidence, 'ws-'))
const logPath = join(evidence, 'probe.log')
const portFile = join(evidence, 'probe.port')
const token = randomBytes(24).toString('hex')
const probeSource = new URL('./w31-mcp-probe-server.mjs', import.meta.url).pathname

const probe = spawn(process.execPath, [probeSource, logPath, token, portFile], { stdio: ['ignore', 'inherit', 'inherit'] })
const started = Date.now()
while (!existsSync(portFile)) {
  if (Date.now() - started > 10000) throw new Error('probe did not start')
  await new Promise((resolve) => setTimeout(resolve, 50))
}
const port = readFileSync(portFile, 'utf8').trim()
const url = `http://127.0.0.1:${port}/mcp`

const child = spawn('agy', ['acp'], {
  cwd: ws,
  env: { ...process.env, HOME: home, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', BROWSER: '/usr/bin/true' },
  stdio: ['pipe', 'pipe', 'pipe']
})
let stderr = ''
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => { stderr += chunk })
const pending = new Map()
let nextId = 1
let buffer = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    const entry = message.id === undefined ? undefined : pending.get(message.id)
    if (!entry) continue
    pending.delete(message.id)
    entry(message)
  }
})
function request(method, params) {
  const id = nextId++
  const frame = { jsonrpc: '2.0', id, method, params }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: method }), 20000)
    pending.set(id, (message) => { clearTimeout(timer); resolve({ frame, message }) })
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  })
}

const report = { agy: 'recorded below', payloadShape: null, steps: [] }
try {
  report.agy = (await import('node:child_process')).execFileSync('agy', ['--version'], { encoding: 'utf8' }).trim()
  const init = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } })
  report.steps.push({ name: 'initialize', ok: init.message?.error === undefined,
    mcpCapabilities: init.message?.result?.agentCapabilities?.mcpCapabilities ?? null })

  const session = await request('session/new', {
    cwd: ws,
    mcpServers: [{ type: 'http', name: 'scry_mcp', url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }]
  })
  // The shape is what a re-run needs; the credential itself is never written.
  report.payloadShape = JSON.parse(JSON.stringify(session.frame).replaceAll(token, '<redacted>'))
  report.steps.push({ name: 'session/new', response: session.message })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  report.probeRequests = existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).length : 0
} catch (error) {
  report.failure = String(error)
} finally {
  child.kill('SIGTERM')
  probe.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 300))
}
report.stderrTail = stderr.split('\n').filter(Boolean).slice(-4)
writeFileSync(join(evidence, 'antigravity-acp.json'), `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
