import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'

// 真机验收：真实 Codex 在 dev App 里跑一轮，然后直接读编排投影。它不在默认 smoke 门禁里，
// 因为真实轮次会消耗 Provider 额度。侧栏项目由会话派生，所以临时 userData 必须先种会话。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = join(root, 'out/main/index.js')
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16)

async function exercise(window, workspace, temp) {
  const assert = require('node:assert/strict')
  const contents = window.webContents
  const marker = 'Y_READY_4C1F'
  const waitFor = async (source, label, ms = 90_000) => {
    const ok = await contents.executeJavaScript(`new Promise(resolve => {
      const started = performance.now(); const deadline = ${ms}
      const check = () => {
        let value = false
        try { value = (${source})() } catch { value = false }
        if (value) return resolve(true)
        if (performance.now() - started > deadline) return resolve(false)
        requestAnimationFrame(check)
      }
      check()
    })`)
    assert.ok(ok, `${label} did not become true`)
  }
  await waitFor(() => Boolean(document.querySelector('textarea[aria-label="描述任务"]')), 'composer mount', 60_000)
  // 这一条以前在任何分支都超时：项目来自会话，不是 projects.json。
  await waitFor(`() => Boolean(document.querySelector('[data-project-path=' + JSON.stringify(${JSON.stringify(workspace)}) + ']'))`,
    'workspace project listed', 60_000)
  console.log('SESSION_MESSAGING_REAL_TURN=project_listed')
  const opened = await contents.executeJavaScript(`(() => {
    const head = document.querySelector('[data-project-path=' + JSON.stringify(${JSON.stringify(workspace)}) + ']')
    head?.click()
    const rows = [...document.querySelectorAll('.sb-sess-row')]
    const target = rows.find((row) => row.innerText.includes('beta')) ?? rows[0]
    if (!target) return 'no-session-row'
    target.click()
    return 'opened'
  })()`)
  assert.equal(opened, 'opened', `session row: ${opened}`)
  await waitFor(() => Boolean(document.querySelector('textarea[aria-label="描述任务"]')), 'composer ready', 30_000)
  const typed = await contents.executeJavaScript(`(() => {
    const box = document.querySelector('textarea[aria-label="描述任务"]')
    if (!box) return 'no-composer'
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(box, ${JSON.stringify(`Reply with exactly: ${marker}`)})
    box.dispatchEvent(new Event('input', { bubbles: true }))
    return 'typed'
  })()`)
  assert.equal(typed, 'typed', `composer: ${typed}`)
  await contents.executeJavaScript(`document.querySelector('.composer .send')?.click()`)
  const transcript = () => contents.executeJavaScript('document.body.innerText')
  const deadline = Date.now() + 240_000
  let text = ''
  while (Date.now() < deadline) {
    text = await transcript()
    if (text.includes(marker)) break
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  assert.ok(text.includes(marker), `real turn did not answer:\n${text.slice(-1200)}`)
  assert.doesNotMatch(text, /process exited with code \d+/i, 'the turn crashed')
  return { answered: true, tail: text.slice(-600) }
}

try {
  const temp = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'scry-session-msg-')))
  const workspace = join(temp, 'workspace')
  await mkdir(workspace, { recursive: true })
  const cwd = await realpath(workspace)
  const userData = join(temp, 'userData')
  await mkdir(userData, { recursive: true })
  // 侧栏项目 = 会话按 cwd 分组（app-store.ts listProjects）。没有会话就没有项目行。
  const catalog = ['alpha', 'beta'].map((sessionId, index) => ({
    sessionId,
    externalSessionId: sessionId,
    runId: `${sessionId}-turn-0`,
    providerId: 'codex',
    runtimeProvider: 'codex_cli',
    cwd,
    preview: sessionId,
    ts: 1_700_000_000_000 + index
  }))
  await writeFile(join(userData, 'app-sessions.json'), JSON.stringify(catalog))
  await writeFile(join(userData, 'recent-folders.json'), JSON.stringify([cwd]))
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const bootstrap = join(temp, 'app')
  await mkdir(bootstrap)
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'main.cjs' }))
  await writeFile(join(bootstrap, 'main.cjs'), `
    const { app } = require('electron')
    app.setAppPath(${JSON.stringify(root)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    app.setPath('userData', ${JSON.stringify(userData)})
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', async () => {
        try {
          const result = await (${exercise.toString()})(window, ${JSON.stringify(cwd)}, ${JSON.stringify(temp)})
          console.log('SESSION_MESSAGING_REAL_TURN=passed ' + JSON.stringify(result))
          app.exit(0)
        } catch (error) { console.error(error); app.exit(1) }
      })
    })
    import(${JSON.stringify(pathToFileURL(entry).href)}).catch(error => { console.error(error); app.exit(1) })
  `)
  const output = await new Promise((resolve, reject) => {
    const child = spawn(electron, [bootstrap, '--disable-gpu'], {
      env: { ...process.env, TMPDIR: tmpdir(), SCRY_TEST_APP: '1', SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1', SCRY_REMOTE_HOST: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let text = ''
    const timer = setTimeout(() => {
      stopOwnedApp(child).then(
        () => reject(new Error(`real-turn fixture timed out; retained at ${temp}:\n${text.slice(-4000)}`)),
        (error) => reject(new Error(`real-turn cleanup unknown; retained at ${temp}`, { cause: error }))
      )
    }, 600_000)
    child.stdout.on('data', (chunk) => { text += chunk.toString() })
    child.stderr.on('data', (chunk) => { text += chunk.toString() })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (text.includes('SESSION_MESSAGING_REAL_TURN=passed')) resolve(text)
      else reject(new Error(`real-turn fixture failed (${code ?? signal}):\n${text.slice(-4000)}`))
    })
  })
  // 投影证据：这一轮真的落成了 run，不是只渲染了文本。
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(userData, 'orchestration', 'orchestration.db'), { readOnly: true })
  const rows = db.prepare('SELECT run_id, session_key, origin, hop, grant_id, lifecycle FROM orch_p_run ORDER BY intent_seq').all()
  console.log('SESSION_MESSAGING_REAL_TURN=runs ' + JSON.stringify(rows))
  assert.ok(rows.length > 0, 'no run was projected')
  const line = output.split('\n').filter((entry) => entry.startsWith('SESSION_MESSAGING_REAL_TURN=')).join('\n')
  console.log(`Real Codex turn with the session group issued:\n${line}`)
  console.log(`retained temp: ${temp}`)
} catch (error) {
  console.error(error)
  process.exit(1)
}