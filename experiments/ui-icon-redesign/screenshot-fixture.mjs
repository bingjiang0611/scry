// Builds the icon fixture with the app's real stylesheet and captures it in both themes from
// a throwaway Electron instance (isolated HOME/userData, no window shown).
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import electron from 'electron'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(dirname(here))
const outDir = process.argv[2] ?? join(here, 'shots')
const temp = await mkdtemp(join(tmpdir(), 'scry-icon-fixture-'))

try {
  await mkdir(outDir, { recursive: true })
  await Promise.all(['home', 'userData', 'sessionData'].map((name) => mkdir(join(temp, name), { recursive: true })))

  await build({
    configFile: false, root: temp, envDir: temp, logLevel: 'error', esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@shared': join(root, 'src/shared') } },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: temp, emptyOutDir: false, copyPublicDir: false, minify: false,
      lib: {
        entry: join(here, 'icon-fixture.tsx'), formats: ['iife'], name: 'IconFixture',
        fileName: () => 'fixture.js', cssFileName: 'fixture'
      }
    }
  })

  await writeFile(join(temp, 'index.html'), `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; font-src 'self' data:">
    <link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>`)

  await writeFile(join(temp, 'main.cjs'), `
    const { app, BrowserWindow } = require('electron')
    const fs = require('node:fs')
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
    app.setPath('userData', ${JSON.stringify(join(temp, 'userData'))})
    app.setPath('sessionData', ${JSON.stringify(join(temp, 'sessionData'))})
    const outDir = ${JSON.stringify(outDir)}
    app.whenReady().then(async () => {
      app.dock?.hide()
      const win = new BrowserWindow({
        show: false, width: 1180, height: 400, useContentSize: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
      })
      win.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }))
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      try {
        await win.loadFile(${JSON.stringify(join(temp, 'index.html'))})
        const shoot = async (theme, file) => {
          await win.webContents.executeJavaScript(
            "document.documentElement.dataset.theme = " + JSON.stringify(theme) +
            "; document.documentElement.style.colorScheme = " + JSON.stringify(theme) + "; true")
          await new Promise((resolve) => setTimeout(resolve, 300))
          const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1180, height: 400 })
          fs.writeFileSync(require('node:path').join(outDir, file), image.toPNG())
        }
        const inventory = await win.webContents.executeJavaScript(\`JSON.stringify((() => {
          const svgs = [...document.querySelectorAll('svg.ico')]
          const sizes = {}
          for (const svg of svgs) {
            const rect = svg.getBoundingClientRect()
            const key = Math.round(rect.width) + 'x' + Math.round(rect.height)
            sizes[key] = (sizes[key] ?? 0) + 1
          }
          return {
            icons: svgs.length,
            sizes,
            strokeWidths: [...new Set(svgs.map((s) => getComputedStyle(s).strokeWidth))],
            colors: [...new Set(svgs.map((s) => getComputedStyle(s).stroke))].length
          }
        })())\`)
        await shoot('dark', '03-all-icons-dark.png')
        await shoot('light', '04-all-icons-light.png')
        console.log('SCRY_ICON_FIXTURE=' + inventory)
        app.exit(0)
      } catch (error) { console.error(error); app.exit(1) }
    })
  `)

  await new Promise((resolve, reject) => {
    const child = spawn(electron, [join(temp, 'main.cjs'), '--disable-gpu'], {
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: join(temp, 'home'), SCRY_TEST_APP: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), 90_000)
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => {
      clearTimeout(timer)
      const result = output.match(/^SCRY_ICON_FIXTURE=(.+)$/m)?.[1]
      if (code === 0 && result) { console.log(result); resolve() }
      else reject(new Error(`icon fixture failed (${code}): ${output}`))
    })
  })
} finally {
  await rm(temp, { recursive: true, force: true })
}