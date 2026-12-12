import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, copyFile, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'

// 真机验收：在 dev App 里让真实 Codex 跑一轮，然后读编排投影。
// 不经侧栏：侧栏项目在 daemon 模式下不由 app-sessions.json 派生（见报告 §1.24），
// 所以这里直接用 App 自己的会话 API 建会话并发提示。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = join(root, 'out/main/index.js')

// 必须在渲染进程里跑：window.scry 由 contextBridge 注入页面，主进程拿不到。
async function exercise(window, workspace) {
  const script = `(async () => {
    const api = window.scry && window.scry.conversations
    if (!api) return { stage: 'api', message: 'window.scry.conversations missing' }
    const started = []
    const send = async (prompt) => {
      const conversation = await api.create(${JSON.stringify(workspace)})
      const preview = await api.preview(conversation.id, { providerId: 'codex', permissionMode: 'full_access' })
      const result = await api.send({
        conversationId: conversation.id,
        expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey,
        commandId: 'real-turn-' + started.length + '-' + Date.now(),
        prompt,
        selectedItems: [],
        providerId: 'codex',
        permissionMode: 'full_access'
      })
      if (result.status !== 'accepted') return { refused: result.reason || 'no reason given' }
      started.push({ conversationId: conversation.id, runId: result.runId })
      return result
    }
    try {
      const first = await send('Reply with exactly: Y_READY_4C1F')
      if (first.refused) return { stage: 'send', refused: first.refused, started }
      const deadline = Date.now() + 300000
      let page = null
      while (Date.now() < deadline) {
        page = await api.read(started[0].conversationId)
        if (!page.summary.activeRunId && page.turns.length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      return {
        stage: 'done',
        started,
        turns: page.turns.length,
        delivery: page.turns.map((turn) => (turn.delivery && turn.delivery.status) || 'unknown'),
        outcome: page.summary.lastRunOutcome
      }
    } catch (error) {
      return { stage: 'error', message: String((error && error.message) || error), started }
    }
  })()`
  const result = await window.webContents.executeJavaScript(script)
  console.log(`SESSION_MESSAGING_REAL_TURN=stage ${JSON.stringify(result)}`)
  if (result.stage !== 'done') throw new Error(`real turn stopped at ${result.stage}: ${result.refused ?? result.message ?? 'unknown'}`)
  if (!(result.turns >= 1)) throw new Error('no turn was recorded')
  if (result.outcome === 'failed') throw new Error('the real turn failed')
  return result
}

try {
  const temp = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'scry-session-msg-')))
  const workspace = join(temp, 'workspace')
  await mkdir(workspace, { recursive: true })
  const cwd = await realpath(workspace)
  const userData = join(temp, 'userData')
  await mkdir(userData, { recursive: true })
  // What the directory picker persists when a person chooses this folder: the daemon accepts a
  // cwd only when it is one of these, and it re-checks it on every send.
  await writeFile(join(userData, 'recent-folders.json'), JSON.stringify([cwd]))
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const bootstrap = join(temp, 'app')
  await mkdir(bootstrap)
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'main.cjs' }))
  await writeFile(join(bootstrap, 'main.cjs'), `
    const { app, BrowserWindow } = require('electron')
    app.setAppPath(${JSON.stringify(root)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    app.setPath('userData', ${JSON.stringify(userData)})
    // 第一个 did-finish-load 可能属于还没接 preload 的窗口，所以轮询所有窗口等 bridge。
    let started = false
    const deadline = Date.now() + 120_000
    const pick = async () => {
      if (started) return
      for (const window of BrowserWindow.getAllWindows()) {
        let ready = false
        try {
          ready = await window.webContents.executeJavaScript('Boolean(window.scry && window.scry.conversations)')
        } catch { ready = false }
        if (!ready) continue
        started = true
        try {
          const result = await (${exercise.toString()})(window, ${JSON.stringify(cwd)})
          console.log('SESSION_MESSAGING_REAL_TURN=passed ' + JSON.stringify(result))
          app.exit(0)
        } catch (error) { console.error('SESSION_MESSAGING_REAL_TURN=failed', error); app.exit(1) }
        return
      }
      if (Date.now() > deadline) {
        console.error('SESSION_MESSAGING_REAL_TURN=failed no window exposed window.scry')
        app.exit(1)
        return
      }
      setTimeout(pick, 250)
    }
    app.whenReady().then(pick)
    import(${JSON.stringify(pathToFileURL(entry).href)}).catch(error => { console.error(error); app.exit(1) })
  `)
  const output = await new Promise((resolve, reject) => {
    const child = spawn(electron, [bootstrap, '--disable-gpu'], {
      // The temporary-userData recipe from scripts/daemon-mode-smoke.mjs: a plaintext credential
      // for this instance only, and the local host instead of the remote one.
      env: {
        ...process.env,
        TMPDIR: tmpdir(),
        SCRY_TEST_APP: '1',
        SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1',
        SCRY_REMOTE_HOST: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let text = ''
    const timer = setTimeout(() => {
      stopOwnedApp(child).then(
        () => reject(new Error(`real-turn fixture timed out; retained at ${temp}:\n${text.slice(-4000)}`)),
        (error) => reject(new Error(`real-turn cleanup unknown; retained at ${temp}`, { cause: error }))
      )
    }, 900_000)
    child.stdout.on('data', (chunk) => { text += chunk.toString() })
    child.stderr.on('data', (chunk) => { text += chunk.toString() })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (text.includes('SESSION_MESSAGING_REAL_TURN=passed')) resolve(text)
      else reject(new Error(`real-turn fixture failed (${code ?? signal}):\n${text.slice(-4000)}`))
    })
  })
  const evidence = output.split('\n').filter((line) => line.startsWith('SESSION_MESSAGING_REAL_TURN=')).join('\n')
  console.log(evidence)
  // The daemon still holds the live database, so read a copy instead of the file it is writing.
  const probe = join(temp, 'probe.db')
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      await copyFile(join(userData, 'orchestration', `orchestration.db${suffix}`), `${probe}${suffix}`)
    } catch { /* an absent WAL is normal when the writer checkpointed */ }
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(probe, { readOnly: true })
  const rows = db.prepare('SELECT run_id, session_key, origin, hop, grant_id, lifecycle FROM orch_p_run ORDER BY intent_seq').all()
  db.close()
  assert.ok(rows.length > 0, 'no run was projected')
  console.log(`SESSION_MESSAGING_REAL_TURN=projection ${JSON.stringify(rows)}`)
  console.log(`retained temp: ${temp}`)
} catch (error) {
  console.error(error)
  process.exit(1)
}