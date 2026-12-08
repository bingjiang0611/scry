import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { runUiCampaign } from './ui-campaign.mjs'
import { buildCapabilityFixtures } from './session-capability-fixture-build.mjs'

// Screenshots of production overlays at the window edges, for before/after comparison.
// Runs the isolated hidden-window fixture, so it never shows a window or takes focus.
// Usage: SCRY_OVERLAY_SHOTS_DIR=/abs/dir node scripts/overlay-extremes-shots.mjs [label]

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = process.env.SCRY_OVERLAY_SHOTS_DIR
if (!outDir) throw new Error('SCRY_OVERLAY_SHOTS_DIR must point at the output directory')
const label = process.argv[2] ?? 'shots'

const temp = await mkdtemp(join(tmpdir(), 'scry-overlay-shots-'))
await Promise.all(['home', 'userData', 'sessionData'].map((name) => mkdir(join(temp, name))))
await buildCapabilityFixtures({ root, temp, fixtures: ['overlays'] })

const mainScript = `
const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
const finish = (result) => process.stdout.write('SCRY_UI_SMOKE_RESULT=' + JSON.stringify(result) + '\\n', () => app.exit(0))
if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
app.setPath('userData', ${JSON.stringify(join(temp, 'userData'))})
app.setPath('sessionData', ${JSON.stringify(join(temp, 'sessionData'))})
app.whenReady().then(async () => {
  app.dock?.hide()
  const win = new BrowserWindow({ enableLargerThanScreen: true, width: 1280, height: 860, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  win.webContents.on('console-message', (event) => { if (event.level === 'error') console.error('Renderer:', event.message) })
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }))
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  await win.loadFile(${JSON.stringify(join(temp, 'overlays.html'))})
  const run = (expression) => win.webContents.executeJavaScript(expression)
  const frames = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  // Wait for the element itself to finish its entrance, or the shot catches opacity 0.
  const settle = (selector) => run('(async () => { const deadline = Date.now() + 3000; while (Date.now() < deadline) { const node = document.querySelector(' + JSON.stringify(selector) + '); if (node && node.getAnimations().every(animation => animation.playState === "finished")) return true; await new Promise(resolve => requestAnimationFrame(resolve)) } throw new Error("never settled: " + ' + JSON.stringify(selector) + ') })()')
  const shoot = async (name) => {
    await frames()
    const image = await win.webContents.capturePage()
    writeFileSync(join(${JSON.stringify(outDir)}, ${JSON.stringify(label)} + '-' + name + '.png'), image.toPNG())
  }
  const close = async () => { await run('window.overlayFixture?.hide()'); await new Promise(resolve => setTimeout(resolve, 280)) }
  const taken = []
  await shoot('baseline'); taken.push('baseline')
  for (const [id, name, selector] of [['probe-right', 'right-menu', '.sb-project-menu'], ['probe-clipped', 'clipped-menu', '.sb-project-menu'], ['probe-bottom', 'bottom-menu', '.sb-session-menu'], ['probe-tall', 'tall-dialog', '.probe-tall-modal']]) {
    await run('document.getElementById(' + JSON.stringify(id) + ')?.click()')
    await settle(selector)
    await shoot(name); taken.push(name)
    await close()
  }
  finish({ label: ${JSON.stringify(label)}, taken, window: win.getSize() })
})
`

await writeFile(join(temp, 'main.cjs'), mainScript)
const result = await runUiCampaign({ electron, script: join(temp, 'main.cjs'), env: process.env })
process.stdout.write(JSON.stringify(result) + '\n')