import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import electron from 'electron'
import { exerciseBadge, exerciseCard, exerciseContainer, exerciseEmpty, exerciseRoots, exerciseSingleColumn, helperSource } from './session-messaging-ui-checks.mjs'

/**
 * Clicks through the cross-session messaging UI in a real Electron window. The components are the
 * shipped ones and the window is sandboxed with a temp HOME and userData; only the IPC surface is
 * stubbed, so this proves rendering, state and clicks — not the daemon behind them.
 *
 * Set SCRY_SESSION_MESSAGING_SCREENSHOT_DIR to keep one PNG per slice.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const temp = await mkdtemp(join(tmpdir(), 'scry-session-messaging-ui-'))
const shotDir = process.env.SCRY_SESSION_MESSAGING_SCREENSHOT_DIR ?? ''
const modes = [
  ['container', exerciseContainer],
  ['narrow', exerciseContainer],
  ['single-column', exerciseSingleColumn],
  ['roots', exerciseRoots],
  ['empty', exerciseEmpty],
  ['badge', exerciseBadge],
  ['card', exerciseCard]
]

try {
  await Promise.all(['home', 'userData', 'sessionData'].map((name) => mkdir(join(temp, name))))
  if (shotDir) await mkdir(shotDir, { recursive: true })
  await build({
    configFile: false,
    root: temp,
    envDir: temp,
    logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@shared': join(root, 'src/shared') } },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: temp,
      emptyOutDir: false,
      copyPublicDir: false,
      minify: false,
      lib: {
        entry: join(root, 'scripts/fixtures/session-messaging-smoke.tsx'),
        formats: ['iife'],
        name: 'SessionMessagingFixture',
        fileName: () => 'fixture.js',
        cssFileName: 'fixture'
      }
    }
  })
  await writeFile(
    join(temp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src data:"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>'
  )
  const steps = modes.map(([mode, fn]) => ({ mode, src: `(() => {${helperSource}return (${fn.toString()})()})()` }))
  await writeFile(
    join(temp, 'main.cjs'),
    `
    const { app, BrowserWindow } = require('electron')
    const { writeFileSync } = require('node:fs')
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
    app.setPath('userData', ${JSON.stringify(join(temp, 'userData'))})
    app.setPath('sessionData', ${JSON.stringify(join(temp, 'sessionData'))})
    const steps = ${JSON.stringify(steps)}
    const shotDir = ${JSON.stringify(shotDir)}
    app.whenReady().then(async () => {
      app.dock?.hide()
      const win = new BrowserWindow({ show: false, width: 900, height: 620, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
      win.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }))
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const results = {}
      try {
        for (const step of steps) {
          await win.loadFile(${JSON.stringify(join(temp, 'index.html'))}, { query: { mode: step.mode } })
          results[step.mode] = await win.webContents.executeJavaScript(step.src)
          if (shotDir) {
            const image = await win.webContents.capturePage()
            writeFileSync(shotDir + '/slice-' + step.mode + '.png', image.toPNG())
          }
        }
        console.log('SCRY_SESSION_MESSAGING_RESULT=' + JSON.stringify(results))
        app.exit(0)
      } catch (error) { console.error(error); app.exit(1) }
    })
  `
  )
  await new Promise((resolve, reject) => {
    const child = spawn(electron, [join(temp, 'main.cjs')], {
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: join(temp, 'home') },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), 90_000)
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => {
      clearTimeout(timer)
      const line = output.match(/^SCRY_SESSION_MESSAGING_RESULT=(.+)$/m)?.[1]
      if (code === 0 && line) { console.log(line); resolve() }
      else reject(new Error(`session messaging UI smoke failed (${code}): ${output.slice(-1500)}`))
    })
  })
} finally {
  await rm(temp, { recursive: true, force: true })
}
