// Boots the real built app against an isolated userData/home so the screenshots show the
// shipped shell without touching the user's own instance or records.
// Captures through CDP (Page.captureScreenshot) with SCRY_TEST_APP=1, so no window is shown.
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(dirname(here))
const outDir = process.argv[2] ?? join(here, 'shots')
const port = 9400 + Math.floor(Math.random() * 200)
const temp = await mkdtemp(join(tmpdir(), 'scry-icon-shots-'))
const childLog = []

await mkdir(outDir, { recursive: true })
await Promise.all(['home', 'userData', 'sessionData', 'workspace'].map((name) => mkdir(join(temp, name), { recursive: true })))

const child = spawn(electron, [
  join(root, 'out/main/index.js'),
  `--user-data-dir=${join(temp, 'userData')}`,
  `--remote-debugging-port=${port}`,
  '--disable-gpu',
  '--no-first-run',
  '--disable-background-timer-throttling'
], {
  env: { ...process.env, HOME: join(temp, 'home'), TMPDIR: tmpdir(), SCRY_TEST_APP: '1' },
  stdio: ['ignore', 'pipe', 'pipe']
})
child.stdout.on('data', (chunk) => childLog.push(String(chunk)))
child.stderr.on('data', (chunk) => childLog.push(String(chunk)))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function findPageTarget() {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await response.json()
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
      if (page) return page
    } catch {}
    await sleep(300)
  }
  return undefined
}

class Cdp {
  #socket
  #id = 0
  #pending = new Map()
  static async connect(url) {
    const client = new Cdp()
    client.#socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      client.#socket.addEventListener('open', resolve, { once: true })
      client.#socket.addEventListener('error', reject, { once: true })
    })
    client.#socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      const entry = client.#pending.get(message.id)
      if (!entry) return
      client.#pending.delete(message.id)
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
      else entry.resolve(message.result)
    })
    return client
  }
  send(method, params = {}) {
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    return result.result?.value
  }
  async shoot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })
    await writeFile(join(outDir, file), Buffer.from(data, 'base64'))
    return file
  }
}

const report = { shots: [], viewport: null, errors: [] }

try {
  const target = await findPageTarget()
  if (!target) throw new Error(`no page target on ${port}\n${childLog.join('')}`)
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Log.enable')

  // Wait for the shell to paint something structural before capturing.
  let ready = false
  for (let attempt = 0; attempt < 100; attempt++) {
    ready = await cdp.evaluate("!!document.querySelector('svg.ico') && document.readyState === 'complete'")
    if (ready) break
    await sleep(300)
  }
  if (!ready) throw new Error('renderer never painted an icon')
  await sleep(1200)

  report.viewport = await cdp.evaluate('JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio,icons:document.querySelectorAll("svg.ico").length,theme:document.documentElement.dataset.theme})')
  report.shots.push(await cdp.shoot('01-shell-dark.png'))

  // The app reads its theme from localStorage; seed it and reload so the app applies it itself.
  await cdp.evaluate("localStorage.setItem('scry.theme', 'light')")
  await cdp.send('Page.reload', { ignoreCache: false })
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await cdp.evaluate("document.readyState === 'complete' && document.documentElement.dataset.theme === 'light' && !!document.querySelector('svg.ico')")) break
    await sleep(300)
  }
  await sleep(900)
  report.shots.push(await cdp.shoot('02-shell-light.png'))

  // Structural inventory so the screenshots can be read against real numbers, not guesses.
  report.inventory = await cdp.evaluate(`JSON.stringify((() => {
    const sizes = {}
    for (const svg of document.querySelectorAll('svg.ico')) {
      const rect = svg.getBoundingClientRect()
      const key = Math.round(rect.width) + 'x' + Math.round(rect.height)
      sizes[key] = (sizes[key] ?? 0) + 1
    }
    return {
      iconSizes: sizes,
      strokeWidths: [...new Set([...document.querySelectorAll('svg.ico')].map((s) => getComputedStyle(s).strokeWidth))],
      sidebarNav: [...document.querySelectorAll('.sb-navitem')].map((n) => n.textContent.trim()),
      hasComposer: !!document.querySelector('.runtime-composer'),
      hasPinned: !!document.querySelector('.pinned-summary')
    }
  })())`)
  console.log('SCRY_ICON_SHOTS=' + JSON.stringify(report))
} catch (error) {
  console.error(String(error))
  console.error('--- child log ---')
  console.error(childLog.join(''))
  process.exitCode = 1
} finally {
  child.kill('SIGTERM')
  await sleep(500)
  child.kill('SIGKILL')
  await rm(temp, { recursive: true, force: true })
}