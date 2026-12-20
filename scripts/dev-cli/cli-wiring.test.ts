import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { parseCommand } from './cli-args.mjs'
import { commands } from './commands.mjs'
import { captureProcessIdentity, createInstanceLayout, isIdentityAlive, loadInstance, registryDir, saveInstance } from './registry.mjs'
import { buildCleanBaseEnv, prepareElectronRuntimeRoot } from './runtime-env.mjs'

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const launcher = join(root, 'bin/scry-dev')
const env = { ...process.env, HTTP_PROXY: 'socks5h://127.0.0.1:10808' }
const alias = () => `wiring-${randomUUID().slice(0, 10)}`

function invoke(args: string[], cwd = root, npm = false) {
  const prefix = relative(cwd, root).startsWith('..') ? ['--prefix', root] : []
  const result = spawnSync(npm ? 'npm' : launcher, npm ? [...prefix, 'run', '--silent', 'devctl', '--', ...args] : args, {
    cwd, env, encoding: 'utf8', timeout: 80_000, maxBuffer: 8 * 1024 * 1024
  })
  if (result.error) throw result.error
  return result
}

function call(args: string[], cwd = root, npm = false) {
  const r = invoke([...args, '--json'], cwd, npm)
  expect(r.signal).toBeNull()
  return { code: r.status, response: JSON.parse(r.stdout) }
}

function ok(args: string[], cwd = root, npm = false) {
  const { code, response } = call(args, cwd, npm)
  expect(response, `${args.join(' ')}: ${JSON.stringify(response.error ?? null)}`).toMatchObject({ ok: true })
  expect(code).toBe(0)
  return response.data
}

function invokeFixture(args: string[], modules: Record<string, string>) {
  const entry = new URL('./index.mjs', import.meta.url)
  const runner = `
    import { registerHooks } from 'node:module'
    const modules = ${JSON.stringify(modules)}
    registerHooks({ load(url, context, next) {
      return Object.hasOwn(modules, url) ? { format: 'module', shortCircuit: true, source: modules[url] } : next(url, context)
    } })
    process.argv.splice(1, 0, 'scry-dev')
    await import(${JSON.stringify(entry.href)})
  `
  return spawnSync(process.execPath, ['--input-type=module', '-e', runner, '--', ...args], { encoding: 'utf8', timeout: 10_000 })
}

async function interrupt(args: string[], signal: NodeJS.Signals) {
  const child = spawn(launcher, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const frames: { type: string, payload: { ok?: boolean } }[] = []
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => signal ? reject(new Error(`Exited on ${signal}: ${stderr}`)) : resolve(code))
      lines.on('line', line => {
        try {
          const frame = JSON.parse(line)
          frames.push(frame)
          if (args[0] === 'chat' ? frame.type === 'started' : frame.type === 'event' || frame.type === 'warning') {
            if (!child.killed) child.kill(signal)
          }
        } catch (error) { reject(error) }
      })
    })
    expect(code).toBe(8)
    expect(frames[0].type).toBe('started')
    expect(frames.filter(frame => ['error', 'result'].includes(frame.type))).toEqual([frames.at(-1)])
    expect(frames.at(-1)).toMatchObject({ type: 'error', payload: { ok: false, error: { code: 'interrupted' } } })
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

const expected = {
  doctor: '', abi: 'status to-node to-electron', app: 'start ls status restart crash stop rm logs',
  daemon: 'start status call subscribe restart crash stop',
  ui: 'click dblclick hover type key resize reload wait screenshot snapshot console eval rpc select-project new-chat select-provider select-profile select-model send answer',
  chat: 'providers controls new list read send wait status questions answer queue steer stop fork rewind delete',
  fault: 'arm status release clear', state: 'inspect read write rm snapshot diff', db: 'tables schema explain integrity query exec',
  seed: '', inspect: '', evidence: '', timeline: '', watch: '', dump: '', assert: '', verify: 'plan run catalog', schema: ''
}

describe('unified CLI wiring', () => {
  beforeAll(async () => { await prepareElectronRuntimeRoot(root) }, 180_000)

  it.each([
    ['wait', { status: 'failed' }, 1],
    ['wait', { status: 'cancelled', exitCode: 1 }, 1],
    ['send', { status: 'interrupted' }, 1],
    ['send', { sendStatus: 'not_sent', exitCode: 1 }, 1],
    ['steer', { status: 'not_sent' }, 1],
    ['steer', { status: 'unknown' }, 8],
    ['rewind', { status: 'rejected', reason: 'native_session_mismatch', affected: null }, 1],
    ['rewind', { status: 'unverified', reason: 'rewind_outcome_unknown', affected: null }, 1],
    ['rewind', { status: 'rewound' }, 0],
    ['wait', { status: 'awaiting_input', exitCode: 6 }, 6],
    ['send', { status: 'completed', exitCode: 0 }, 0]
  ] as const)('encodes chat %s receipt %j consistently in JSON and NDJSON', (action, result, code) => {
    const receipt = { runId: 'fixture-run', proofChannel: 'preload-rpc', evidence: { history: { status: 'exact' } }, ...result }
    const source = ['chatWait', 'chatSend', 'chatSteer', 'chatRewind'].map(name => `export const ${name} = () => (${JSON.stringify(receipt)})`).join('\n')
    const args = ['chat', action, 'fixture-app', ...(action === 'rewind' ? ['fixture-conversation', '1']
      : action === 'steer' ? ['fixture-conversation', 'prompt'] : [action === 'wait' ? receipt.runId : 'prompt'])]
    const success = code === 0 || code === 6
    const envelope = success ? { ok: true, data: receipt } : { ok: false, error: { exitCode: code, details: receipt } }
    for (const format of ['--json', '--jsonl']) {
      const child = invokeFixture([...args, format], { [new URL('./chat.mjs', import.meta.url).href]: source })
      expect(child.status, child.stderr).toBe(code)
      const frames = child.stdout.trim().split('\n').map(line => JSON.parse(line))
      if (format === '--jsonl') {
        expect(frames.map(frame => frame.type)).toEqual(['started', success ? 'result' : 'error'])
        expect(frames[1].payload).toMatchObject(envelope)
      } else {
        expect(frames).toHaveLength(1)
        expect(frames[0]).toMatchObject(envelope)
      }
    }
  })
  it('still fails unverified daemon cleanup separately from an unverified rewind', () => {
    const daemon = new URL('./daemon.mjs', import.meta.url)
    const child = invokeFixture(['daemon', 'stop', 'fixture', '--json'], {
      [daemon.href]: `export * from ${JSON.stringify(`${daemon.href}?real`)};
        export const daemonStop = () => ({ status: 'unverified', remainingPids: [42] })`
    })
    expect(child.status, child.stderr).toBe(1)
    expect(JSON.parse(child.stdout)).toMatchObject({ ok: false, error: { code: 'cleanup_unverified', details: { remainingPids: [42] } } })
  })

  it('reports partial app stop --all as an error and keeps each cleanup receipt', () => {
    const fixture = realpathSync(mkdtempSync('/tmp/scry-dev-stop-all-test-'))
    const layouts = ['unverifiable', 'clean'].map(alias => createInstanceLayout({ repoRoot: fixture, kind: 'app', alias, homeMode: 'empty' }))
    const [unverifiable, clean] = layouts
    try {
      for (const layout of layouts) saveInstance(fixture, { ...layout, state: 'ready' })
      const protocol = new URL('./protocol.mjs', import.meta.url)
      const processes = new URL('../b4v/process-identity.mjs', import.meta.url)
      const args = ['app', 'stop', '--all', '--keep-data', '--json']
      const fixtureProtocol = `export * from ${JSON.stringify(`${protocol.href}?real`)};
        export const resolveRepoRoot = () => ${JSON.stringify(fixture)};`
      const partial = invokeFixture(args, {
        [protocol.href]: fixtureProtocol,
        [processes.href]: `import * as real from ${JSON.stringify(`${processes.href}?real`)};
          export * from ${JSON.stringify(`${processes.href}?real`)};
          export const processesWithEnv = (key, value) => value === ${JSON.stringify(unverifiable.root)}
            ? { status: 'unavailable' } : real.processesWithEnv(key, value);`
      })
      expect(partial.status, partial.stderr).toBe(1)
      expect(JSON.parse(partial.stdout)).toMatchObject({ ok: false, error: { code: 'cleanup_unverified', exitCode: 1, details: {
        status: 'unverified', items: expect.arrayContaining([
          { id: unverifiable.id, status: 'unverified', remainingPids: [] },
          expect.objectContaining({ id: clean.id, state: 'stopped', cleanup: { status: 'stopped', remainingPids: [] } })
        ])
      } } })
      expect(loadInstance(fixture, unverifiable.id).state).toBe('stopping')
      expect(loadInstance(fixture, clean.id).state).toBe('stopped')
      const stopped = invokeFixture(args, { [protocol.href]: fixtureProtocol })
      expect(stopped.status, stopped.stderr).toBe(0)
      expect(JSON.parse(stopped.stdout)).toMatchObject({ ok: true, data: { status: 'stopped', items: [
        { cleanup: { status: 'stopped' } }, { cleanup: { status: 'stopped' } }
      ] } })
    } finally {
      for (const layout of layouts) rmSync(layout.root, { recursive: true, force: true })
      rmSync(registryDir(fixture), { recursive: true, force: true })
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 30_000)

  it('exports one complete schema tree and help at each level', () => {
    const schema = ok(['schema'])
    expect(Object.keys(schema.commands).sort()).toEqual(Object.keys(expected).sort())
    expect(Object.keys(schema.exitCodes)).toEqual(['0', '1', '2', '3', '4', '5', '6', '8'])
    for (const [name, children] of Object.entries(expected)) {
      const node = schema.commands[name]
      if (children) {
        const names = children.split(' ').sort()
        expect(Object.keys(node.commands).sort(), name).toEqual(names)
      }
      for (const leaf of children ? Object.values(node.commands) : [node]) {
        expect(leaf).toMatchObject({ type: 'object', properties: { args: { type: 'array' }, options: { additionalProperties: false } } })
      }
    }
    const scoped = ok(['schema', 'db', 'query'])
    expect(scoped).toMatchObject(schema.commands.db.commands.query)
    expect(scoped.properties.options.properties.param.type).toBe('array')
    expect(ok(['--help'])).toContain('Usage: scry-dev')
    expect(ok(['db', '--help'])).toContain('List database tables')
    expect(ok(['db', 'query', '--help'])).toContain('--param')
  })

  it('keeps JSON and caller-relative file resolution identical through both launchers', () => {
    const entries = ['scripts/dev-cli/commands.mjs', 'src/main/background-service-status.ts']
    const external = realpathSync(mkdtempSync('/tmp/scry-wave2-external-'))
    try {
      for (const [i, cwd] of [root, join(root, 'src/main'), external].entries()) {
        const file = relative(cwd, join(root, entries[i % entries.length]))
        const argv = ['verify', 'plan', '--file', file]
        const direct = ok(argv, cwd)
        const npm = ok(argv, cwd, true)
        expect(direct.changedFiles).toEqual([entries[i % entries.length]])
        expect(npm).toEqual(direct)
        for (const throughNpm of [false, true]) {
          expect(call(['verify', 'no-such-command'], cwd, throughNpm)).toMatchObject({ code: 1, response: { ok: false, error: { code: 'unknown_command' } } })
          expect(call(['doctor', '--no-such-flag'], cwd, throughNpm)).toMatchObject({ code: 1, response: { ok: false, error: { code: 'unknown_option' } } })
        }
      }
    } finally { rmSync(external, { recursive: true, force: true }) }
  }, 30_000)

  it.each([
    ['db', 'exec', '--target-real', 'SELECT 1'],
    ['state', 'write', '--target-real', 'test.json', '{}'],
    ['state', 'write', '--target-real', 'test.json', '--file', '/nonexistent/scry-w3-deny-before-io'],
    ['state', 'rm', '--target-real', 'test.json'],
    ['app', 'stop', '--target-real'],
    ['daemon', 'stop', '--target-real'],
    ['app', 'crash', '--target-real'],
    ['daemon', 'crash', '--target-real']
  ])('rejects production mutations before reading input or resolving an instance: %j', (...args) => {
    expect(call(args)).toMatchObject({ code: 4, response: { ok: false, error: { code: 'real_userdata_write_forbidden' } } })
  })

  it('parses repeated paths and SQL bindings, booleans and literal args without guessing', () => {
    const sub = join(root, 'src/main')
    const parse = (args: string[]) => parseCommand(commands, args, sub).options
    expect(parse(['chat', 'send', 'app1', '--attach', 'a', '--attach=b', '--no-wait', '--', '--json'])).toMatchObject({
      wait: false, prompt: '--json', attach: [join(sub, 'a'), join(sub, 'b')]
    })
    expect(parse(['app', 'start', '--no-observer', '--no-auto-fix', '--workspace=../..'])).toMatchObject({ noObserver: true, noAutoFix: true, workspace: root })
    expect(parse(['db', 'query', '--target-real', 'SELECT ?, ?', '--param', '1', '--param', '"two"'])).toMatchObject({
      targetReal: true, sql: 'SELECT ?, ?', param: [1, 'two']
    })
    expect(() => parse(['app', 'start', '--provider', 'bad'])).toThrow(/one of/)
    expect(() => parse(['app', 'start', '--visible', '--no-visible'])).toThrow(/once/)
    const bad = invoke(['watch', 'missing-instance', '--timeout=0'])
    const frames = bad.stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(bad.status).toBe(2)
    expect(frames.map(f => f.type)).toEqual(['started', 'error'])
    const invalidStream = invoke(['chat', 'wait', '--stream', '--timeout=oops'])
    expect(invalidStream.status).toBe(1)
    expect(JSON.parse(invalidStream.stdout)).toMatchObject({ type: 'error', payload: { error: { code: 'invalid_arguments' } } })
    expect(call(['watch', '--timeout=0'])).toMatchObject({ code: 1, response: { ok: false } })
  })

  it.each([false, true])('starts a real smoke daemon despite SOCKS proxy; verifies offline capture and recovery (supervised=%s)', async supervised => {
    const clean = buildCleanBaseEnv({ HTTP_PROXY: env.HTTP_PROXY, http_proxy: 'ftp://proxy', HTTPS_PROXY: 'https://proxy:444',
      https_proxy: 'http://proxy:443', ALL_PROXY: env.HTTP_PROXY, all_proxy: env.HTTP_PROXY, NO_PROXY: 'localhost', no_proxy: '127.0.0.1' })
    expect(clean).toEqual({ HTTPS_PROXY: 'https://proxy:444', https_proxy: 'http://proxy:443', NO_PROXY: 'localhost', no_proxy: '127.0.0.1' })
    const name = alias()
    const temp = mkdtempSync('/tmp/scry-wave2-files-')
    const identities = []
    let instance
    try {
      instance = ok(['daemon', 'start', '--name', name, '--provider', 'smoke', '--home', 'empty', '--no-auto-fix', ...(supervised ? ['--supervised'] : [])])
      identities.push(instance.daemon, instance.launcher)
      expect(readFileSync(instance.appLog, 'utf8')).toMatch(/Stripped unsupported proxy variables:.*\bHTTP_PROXY\b/)
      expect(ok(['daemon', 'call', name, 'daemonInfo'])).toMatchObject({ protocol: 3, build: instance.buildId, activeRuns: 0 })
      expect(call(['db', 'tables', name, '--db', 'orch'])).toMatchObject({ response: { ok: false, error: { code: 'orchestration_exclusive_lock' } } })
      expect(ok(['db', 'tables', name, '--db', 'orch', '--offline']).rows).toContainEqual({ name: 'orch_p_run' })
      const restarted = ok(['daemon', 'status', name])
      identities.push(restarted.daemon, restarted.supervisor)
      expect(restarted.daemon.identityKey).not.toBe(instance.daemon.identityKey)
      expect(restarted.daemonInfo.build).toBe(instance.buildId)
      if (!supervised) {
        const sub = join(root, 'src/main')
        const sqlFile = join(temp, 'input.sql')
        writeFileSync(sqlFile, 'CREATE TABLE wave2 (value TEXT)')
        ok(['db', 'exec', name, '--file', relative(sub, sqlFile)], sub, true)
        ok(['db', 'exec', name, 'INSERT INTO wave2 VALUES (?)', '--param', JSON.stringify('hello')])
        expect(ok(['db', 'query', name, 'SELECT value FROM wave2']).rows).toEqual([{ value: 'hello' }])
        const snapshot = join(temp, 'state.json')
        ok(['state', 'snapshot', name, '--consistent', '--out', relative(sub, snapshot)], sub, true)
        expect(JSON.parse(readFileSync(snapshot, 'utf8')).consistency).toBe('daemon-quiesced')
        expect(ok(['evidence', name, 'missing-run', '--offline'])).toMatchObject({ runId: 'missing-run', orchestration: { status: 'exact' } })
        await interrupt(['daemon', 'subscribe', name, '--follow'], 'SIGINT')
        await interrupt(['watch', name], 'SIGTERM')
        const timeout = invoke(['daemon', 'subscribe', name, '--follow', '--timeout', '50'])
        expect(timeout.status).toBe(8)
        expect(JSON.parse(timeout.stdout.trim().split('\n').at(-1)!)).toMatchObject({ type: 'error', payload: { error: { code: 'subscribe_timeout' } } })
      }
    } finally {
      if (instance) {
        const stopped = ok(['daemon', 'stop', name])
        expect(stopped.cleanup).toEqual({ status: 'stopped', remainingPids: [] })
        expect(existsSync(instance.root)).toBe(false)
        identities.push(stopped.daemon, stopped.launcher)
        for (const identity of identities.filter(Boolean)) expect(isIdentityAlive(identity)).toBe(false)
      }
      rmSync(temp, { recursive: true, force: true })
    }
  }, 120_000)

  it('seeds the real App before launch and streams terminal chat frames', async () => {
    const name = alias()
    let instance
    try {
      instance = ok(['app', 'start', '--name', name, '--provider', 'smoke', '--home', 'empty', '--no-auto-fix', '--smoke-set', 'default', '--seed', 'git-workspace'])
      expect(readFileSync(join(instance.workspace, '.scry-dev-git-fixture'), 'utf8')).toContain('fixture')
      const sent = invoke(['chat', 'send', name, 'Wave 2 smoke', '--provider', 'codex', '--stream', '--timeout=15000'])
      const frames = sent.stdout.trim().split('\n').map(line => JSON.parse(line))
      expect(frames.at(-1)).toMatchObject({ type: 'result', payload: { ok: true, data: { status: 'completed' } } })
      expect(sent.status).toBe(0)
      expect(frames).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'event', payload: expect.objectContaining({ type: 'send_intent', commandId: expect.any(String) }) })]))
      const { runId, conversationId } = frames.at(-1)!.payload.data
      expect(call(['chat', 'steer', name, conversationId, 'too late'])).toMatchObject({ code: 1,
        response: { ok: false, error: { details: { conversationId, status: 'not_sent', proofChannel: 'preload-rpc' } } } })
      const oldDaemon = instance.daemon.identityKey
      expect(ok(['db', 'tables', name, '--db', 'orch', '--offline']).rows).toContainEqual({ name: 'orch_p_run' })
      const restored = ok(['app', 'status', name])
      expect(restored).toMatchObject({ buildId: instance.buildId, liveness: { app: 'alive', daemon: 'alive', observer: 'alive' } })
      expect(restored.daemon.identityKey).not.toBe(oldDaemon)
      expect(ok(['chat', 'status', name, runId]).status).toBe('completed')
      const wait = invoke(['chat', 'wait', name, 'unknown-run', '--stream', '--timeout=50'])
      expect(wait.status).toBe(8)
      expect(JSON.parse(wait.stdout.trim().split('\n').at(-1)!)).toMatchObject({ type: 'error', payload: { error: { code: 'run_wait_timeout' } } })
      await interrupt(['chat', 'wait', name, 'unknown-run', '--stream'], 'SIGTERM')
    } finally {
      if (instance) {
        const stopped = ok(['app', 'stop', name])
        expect(stopped.cleanup).toEqual({ status: 'stopped', remainingPids: [] })
        expect(existsSync(instance.root)).toBe(false)
        for (const id of [instance, stopped].flatMap(record => [record.app, record.daemon, record.supervisor, record.observer])) {
          expect(captureProcessIdentity(id.pid)?.identityKey).not.toBe(id.identityKey)
        }
      }
    }
  }, 120_000)
})
