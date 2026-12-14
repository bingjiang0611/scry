// W31 P6-0 · Codex v2: thread/start acceptance, tool discovery, resume replacement, exposure.
// Usage: node w31-codex-thread-mcp2.mjs <evidenceDir>
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const evidence = process.argv[2]
if (!evidence) {
  console.error('usage: node w31-codex-thread-mcp2.mjs <evidenceDir>')
  process.exit(2)
}
mkdirSync(evidence, { recursive: true })
const home = mkdtempSync(join(evidence, 'home-'))
const ws = mkdtempSync(join(evidence, 'ws-'))
const timeoutMs = Number(process.env.W31_TIMEOUT_MS ?? 30000)
const probeSource = new URL('./w31-mcp-probe-server.mjs', import.meta.url).pathname

function startProbe(tag) {
  const logPath = join(evidence, `probe-${tag}.log`)
  const portFile = join(evidence, `probe-${tag}.port`)
  const token = randomBytes(24).toString('hex')
  const child = spawn(process.execPath, [probeSource, logPath, token, portFile], { stdio: ['ignore', 'inherit', 'inherit'] })
  const started = Date.now()
  while (!existsSync(portFile)) {
    if (Date.now() - started > 10000) throw new Error(`probe ${tag} did not start`)
}
  const port = readFileSync(portFile, 'utf8').trim()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    entries: () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
    stop: () => child.kill('SIGTERM')
  }
}

const codexEnv = { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
mkdirSync(codexEnv.CODEX_HOME, { recursive: true })
// Same argv as src/main/providers/codex-client-pool.ts.
const child = spawn('codex', ['app-server', '--strict-config', '--disable', 'apps', '--disable', 'plugins',
  '--disable', 'remote_plugin', '--disable', 'external_migration', '--disable', 'skill_mcp_dependency_install'],
{ env: codexEnv, stdio: ['pipe', 'pipe', 'pipe'] })
let stderr = ''
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => { stderr += chunk })
const pending = new Map()
let nextId = 1
createInterface({ input: child.stdout }).on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const entry = message.id === undefined ? undefined : pending.get(message.id)
  if (!entry) return
  pending.delete(message.id)
  entry.resolve(message)
})

function request(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    pending.set(id, { resolve: (message) => { clearTimeout(timer); resolve(message) } })
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  })
}
const notify = (method) => child.stdin.write(`${JSON.stringify({ method })}\n`)
const serverConfig = (probe) => ({
  url: probe.url,
  http_headers: { Authorization: `Bearer ${probe.token}` },
  tool_timeout_sec: 30,
  enabled_tools: ['scry_session_list'],
  omit_tools_from: ['code_mode', 'deferred']
})

const report = { codex: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(), steps: [] }
const probes = []
try {
  const first = startProbe('first')
  probes.push(first)
  const init = await request('initialize', {
    clientInfo: { name: 'scry', title: 'Scry', version: '0.1.0' },
    capabilities: { experimentalApi: true, requestAttestation: false }
  })
  notify('initialized')
  report.steps.push({ name: 'initialize', ok: init.error === undefined, error: init.error })

  const thread = await request('thread/start', { cwd: ws, config: { 'mcp_servers.scry_orch': serverConfig(first) } })
  const threadId = thread.result?.thread?.id
  report.steps.push({ name: 'thread/start', ok: thread.error === undefined, error: thread.error, threadId })

  if (threadId) {
    const listed = await request('mcpServerStatus/list', { threadId, detail: 'full' })
    report.steps.push({ name: 'mcpServerStatus/list', ok: listed.error === undefined, error: listed.error, raw: listed.result })
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
  report.steps.push({ name: 'probe-first', requests: first.entries().length, methods: first.entries().map((entry) => entry.rpcMethod) })

  // A second run gets a fresh credential: does thread/resume replace the thread's server config?
  first.stop()
  const second = startProbe('second')
  probes.push(second)
  if (threadId) {
    const resumed = await request('thread/resume', { threadId, config: { 'mcp_servers.scry_orch': serverConfig(second) } })
    report.steps.push({ name: 'thread/resume', ok: resumed.error === undefined, error: resumed.error })
    const relisted = await request('mcpServerStatus/list', { threadId, detail: 'full' })
    report.steps.push({ name: 'mcpServerStatus/list-after-resume', ok: relisted.error === undefined, raw: relisted.result })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    report.steps.push({
      name: 'probe-second',
      requests: second.entries().length,
      authorized: second.entries().every((entry) => entry.authorized),
      methods: second.entries().map((entry) => entry.rpcMethod)
    })
  }

  const psArgs = execFileSync('ps', ['-o', 'args=', '-p', String(child.pid)], { encoding: 'utf8' })
  const psEnv = execFileSync('ps', ['eww', '-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' })
  report.steps.push({
    name: 'exposure',
    argvHasToken: psArgs.includes(first.token) || psArgs.includes(second.token),
    envHasToken: psEnv.includes(first.token) || psEnv.includes(second.token),
    argvHasBearer: psArgs.includes('Bearer')
  })
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error)
} finally {
  probes.forEach((probe) => probe.stop())
  child.kill('SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 300))
}
report.stderrTail = stderr.split('\n').filter((line) => line.trim() !== '').slice(-6)
console.log(JSON.stringify(report, null, 2))
