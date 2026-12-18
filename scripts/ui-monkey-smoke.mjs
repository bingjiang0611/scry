import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { buildCapabilityFixtures } from './session-capability-fixture-build.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const flagValue = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const seeds = flagValue('--seeds', '1337').split(',').map((value) => Number.parseInt(value, 10)).filter(Number.isFinite)
const maxSteps = Number.parseInt(flagValue('--steps', '120'), 10)
const keep = args.includes('--keep')
const temp = await mkdtemp(join(tmpdir(), 'scry-monkey-ui-'))
let failed = false
try {
  await Promise.all(['home', 'userData', 'sessionData'].map((name) => mkdir(join(temp, name), { recursive: true })))
  await buildCapabilityFixtures({ root, temp, fixtures: ['monkey'], base: './' })
  const htmlPath = join(temp, 'monkey.html')
  // Monaco/Shiki code highlighting in the production renderer uses WebAssembly.
  await writeFile(htmlPath, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src data: blob:"><link rel="stylesheet" href="monkey.css"><div id="root"></div><script src="monkey.js"></script>`)
  const harnessPath = join(root, 'scripts/ui-monkey-harness.cjs')
  const mainPath = join(temp, 'main.cjs')
  await writeFile(mainPath, `
    const { app, BrowserWindow } = require('electron')
    const { join } = require('node:path')
    const { createEngine } = require(${JSON.stringify(harnessPath)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
    app.setPath('userData', ${JSON.stringify(join(temp, 'userData'))})
    app.setPath('sessionData', ${JSON.stringify(join(temp, 'sessionData'))})
    const finish = (result) => process.stdout.write('SCRY_UI_SMOKE_RESULT=' + JSON.stringify(result) + '\\n', () => app.exit(result.failed ? 1 : 0))
    app.whenReady().then(async () => {
      app.dock?.hide()
      const win = new BrowserWindow({
        enableLargerThanScreen: true, show: false, width: 1200, height: 850,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
      })
      win.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }))
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const engine = createEngine({ win, htmlPath: ${JSON.stringify(htmlPath)}, maxReplays: 80 })
      try {
        const results = []
        for (const seed of ${JSON.stringify(seeds)}) results.push(await engine.fuzz({ seed, maxSteps: ${maxSteps} }))
        const failed = results.some((result) => result.violation)
        finish({ failed, results })
      } catch (error) {
        console.error(error)
        finish({ failed: true, error: String(error?.stack ?? error) })
      } finally {
        engine.dispose()
      }
    }).catch((error) => { console.error(error); app.exit(1) })
  `)
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: join(temp, 'home') }
  const output = await new Promise((resolve, reject) => {
    const child = spawn(electron, [mainPath, '--disable-gpu', '--disable-backgrounding-occluded-windows'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, Number.parseInt(flagValue('--timeout-ms', '120000'), 10))
    child.stdout.on('data', (chunk) => { text += chunk.toString() })
    child.stderr.on('data', (chunk) => { text += chunk.toString() })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const line = text.match(/^SCRY_UI_SMOKE_RESULT=(.+)$/m)?.[1]
      if (timedOut || !line) { reject(new Error(`Monkey run produced no result (${code ?? signal}, timedOut=${timedOut}):\n${text.slice(-6000)}`)); return }
      resolve(JSON.parse(line))
    })
  })
  console.log(JSON.stringify(output, null, 2))
  if (output.failed) failed = true
} catch (error) {
  failed = true
  console.error(error)
} finally {
  if (!keep) await rm(temp, { recursive: true, force: true })
  else console.error('Kept fixture artifacts at ' + temp)
}
process.exit(failed ? 1 : 0)
