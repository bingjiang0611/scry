#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'
import {
  discoverFixtures,
  fixtureEntrySource,
  outputFileName,
  parseFixtureArgs,
  selectFixtures,
  themesFor
} from './renderer-fixtures-lib.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function usage() {
  return `Usage: node scripts/renderer-fixtures.mjs [fixture-id ...] [options]
       node scripts/renderer-fixtures.mjs --list [--filter text]

Options:
  --theme dark|light|both  Theme(s) to capture (default: dark)
  --out <dir>              PNG output directory (default: .cache/fixtures)
  --filter <text>          Keep fixture ids containing text
  --list                   List matching fixtures, then exit
  --keep                   Keep the temporary build directory for debugging
  --help                   Show this help

Fixture files live next to components as *.fixture.tsx and export
\`export const name = defineFixture({ render: () => <Component /> })\`.
The id is <path under src/renderer/components without .fixture.tsx>:<name>.
Selectors may use * as a wildcard.`
}

async function main() {
  const options = parseFixtureArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return
  }
  const fixtures = discoverFixtures(root)
  const selected = selectFixtures(fixtures, options)
  if (options.list) {
    for (const fixture of selected) console.log(fixture.id)
    if (selected.length === 0 && fixtures.length > 0 && (options.selectors.length > 0 || options.filter)) {
      throw new Error('No fixture matches the requested selector')
    }
    return
  }
  if (selected.length === 0) {
    throw new Error(fixtures.length === 0 ? 'No *.fixture.tsx files found' : 'No fixture matches the requested selector')
  }

  let temp = null
  let entryDir = null
  let child = null
  let timeoutCleanup = false
  let stopCleanupFailed = false
  try {
    temp = await mkdtemp(join(tmpdir(), 'scry-renderer-fixture-'))
    await Promise.all(['home', 'userData', 'sessionData'].map((name) => mkdir(join(temp, name))))
    await mkdir(join(root, '.cache'), { recursive: true })
    entryDir = await mkdtemp(join(root, '.cache', 'renderer-fixtures-'))
    const entryPath = join(entryDir, 'entry.tsx')
    await writeFile(entryPath, fixtureEntrySource(selected))
    const resultsPath = join(temp, 'results.json')
    const outDir = resolve(root, options.out)
    await mkdir(outDir, { recursive: true })
    const themes = themesFor(options.theme)
    const shots = selected.flatMap((fixture) =>
      themes.map((theme) => ({
        fixtureId: fixture.id,
        theme,
        path: join(outDir, outputFileName(fixture.id, theme))
      }))
    )
    const uniquePaths = new Set(shots.map((shot) => shot.path.normalize('NFC').toLowerCase()))
    if (uniquePaths.size !== shots.length) throw new Error('Fixture screenshots would overwrite each other; check fixture ids')

    await build({
      configFile: false,
      root,
      envDir: temp,
      logLevel: 'error',
      esbuild: { jsx: 'automatic' },
      resolve: {
        alias: [
          { find: '@shared', replacement: join(root, 'src/shared') },
          { find: /^@pierre\/diffs(\/.*)?$/, replacement: join(root, 'scripts/fixtures/pierre-diffs-stub.tsx') }
        ]
      },
      define: { 'process.env.NODE_ENV': '"production"' },
      build: {
        outDir: temp,
        emptyOutDir: false,
        copyPublicDir: false,
        minify: false,
        cssCodeSplit: false,
        rollupOptions: {
          input: entryPath,
          output: {
            format: 'iife',
            name: 'ScryFixtureRuntime',
            entryFileNames: 'fixture.js',
            assetFileNames: (asset) => {
              const names = asset.names ?? (asset.name ? [asset.name] : [])
              return names.some((name) => name.endsWith('.css')) ? 'fixture.css' : 'assets/[name]-[hash][extname]'
            }
          }
        }
      }
    })

    await writeFile(join(temp, 'index.html'), `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'">
<link rel="stylesheet" href="./fixture.css">
</head>
<body><div id="root"></div><script src="./fixture.js"></script></body>
</html>`)

    const plan = {
      shots,
      platform: process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'other'
    }
    await writeFile(join(temp, 'main.cjs'), `
      const { app, BrowserWindow, session } = require('electron')
      const fs = require('node:fs')
      const path = require('node:path')
      const enforceHiddenWindows = require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})
      const plan = ${JSON.stringify(plan)}
      const html = path.join(__dirname, 'index.html')
      const resultsPath = ${JSON.stringify(resultsPath)}

      if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
      enforceHiddenWindows(app)

      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      app.whenReady().then(async () => {
        session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
          callback({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('devtools:') })
        })
        const win = new BrowserWindow({
          show: false,
          width: 1400,
          height: 1000,
          useContentSize: true,
          backgroundColor: '#000000',
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false
          }
        })
        let consoleErrors = []
        win.webContents.on('console-message', (event) => {
          if (event.level === 'error' || event.level === 3) {
            const line = event.line ?? event.lineNumber
            consoleErrors.push(event.message + ' (' + event.sourceId + (line != null ? ':' + line : '') + ')')
          }
        })
        win.webContents.on('render-process-gone', (_event, details) => {
          process.stderr.write('Scry fixtures: renderer exited: ' + JSON.stringify(details) + '\\n', () => app.exit(1))
        })

        const read = (expression) => win.webContents.executeJavaScript(expression)
        const until = async (expression, label) => {
          const deadline = Date.now() + 60000
          while (Date.now() < deadline) {
            if (await read(expression)) return
            if (consoleErrors.length > 0) {
              throw new Error(label + ' console errors while booting: ' + consoleErrors.join(' | '))
            }
            await wait(16)
          }
          throw new Error('Timed out waiting for ' + label + (consoleErrors.length ? ': ' + consoleErrors.join(' | ') : ''))
        }
        const fitToFixture = async () => {
          let meta = await read('window.__scryFixtureMeasure()')
          const width = Math.max(1, Math.ceil(meta.width))
          const height = Math.max(1, Math.ceil(meta.height))
          win.setContentSize(width, height)
          meta = await read('window.__scryFixtureMeasure()')
          const [contentWidth, contentHeight] = win.getContentSize()
          const neededWidth = Math.max(1, Math.ceil(meta.bounds.x + meta.bounds.width))
          const neededHeight = Math.max(1, Math.ceil(meta.bounds.y + meta.bounds.height))
          if (neededWidth > 4096 || neededHeight > 4096) {
            throw new Error('fixture content ' + neededWidth + 'x' + neededHeight + ' exceeds the 4096px fixture capture limit')
          }
          if (neededWidth > contentWidth || neededHeight > contentHeight) {
            win.setContentSize(Math.max(contentWidth, neededWidth), Math.max(contentHeight, neededHeight))
            meta = await read('window.__scryFixtureMeasure()')
            const grownWidth = Math.ceil(meta.bounds.x + meta.bounds.width)
            const grownHeight = Math.ceil(meta.bounds.y + meta.bounds.height)
            if (grownWidth > 4096 || grownHeight > 4096) {
              throw new Error('fixture content ' + grownWidth + 'x' + grownHeight + ' exceeds the 4096px fixture capture limit')
            }
          }
          return meta
        }
        const results = []
        let currentFixture = null
        for (const shot of plan.shots) {
          if (currentFixture !== shot.fixtureId) {
            consoleErrors = []
            currentFixture = shot.fixtureId
            await session.defaultSession.clearStorageData().catch(() => {})
            await win.loadFile(html, { query: { fixture: shot.fixtureId, platform: plan.platform, theme: shot.theme } })
            await until('window.__scryFixtureState === "ready" || window.__scryFixtureState === "error"', shot.fixtureId)
            const state = await read('window.__scryFixtureState')
            if (state === 'error') throw new Error(shot.fixtureId + ': ' + await read('window.__scryFixtureError'))
            await fitToFixture()
          }
          await read('window.__scryFixtureApplyTheme(' + JSON.stringify(shot.theme) + ')')
          const meta = await fitToFixture()
          const bounds = meta.bounds
          if (bounds.width <= 0 || bounds.height <= 0) throw new Error(shot.fixtureId + ' rendered an empty box')
          const image = await win.webContents.capturePage(bounds, { stayHidden: true, stayAwake: true })
          if (consoleErrors.length > 0) {
            throw new Error(shot.fixtureId + ' (' + shot.theme + ') console errors: ' + consoleErrors.join(' | '))
          }
          if (image.isEmpty()) throw new Error(shot.fixtureId + ' (' + shot.theme + ') capturePage returned an empty image')
          const size = image.getSize()
          if (size.width <= 0 || size.height <= 0) throw new Error(shot.fixtureId + ' (' + shot.theme + ') captured an empty size')
          const png = image.toPNG()
          if (!png.length) throw new Error(shot.fixtureId + ' (' + shot.theme + ') produced an empty PNG')
          fs.writeFileSync(shot.path, png)
          results.push({ fixtureId: shot.fixtureId, theme: shot.theme, path: shot.path, width: size.width, height: size.height })
        }
        fs.writeFileSync(resultsPath, JSON.stringify(results))
        app.exit(0)
      }).catch((error) => {
        process.stderr.write('[scry-fixture] ' + (error && error.stack ? error.stack : String(error)) + '\\n', () => app.exit(1))
      })
    `)

    const output = await new Promise((resolvePromise, reject) => {
      const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: join(temp, 'home') }
      if (process.env.DISPLAY) env.DISPLAY = process.env.DISPLAY
      if (process.env.WAYLAND_DISPLAY) env.WAYLAND_DISPLAY = process.env.WAYLAND_DISPLAY
      if (process.env.XAUTHORITY) env.XAUTHORITY = process.env.XAUTHORITY
      if (process.env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR
      child = spawn(electron, [
        join(temp, 'main.cjs'),
        `--user-data-dir=${join(temp, 'userData')}`,
        '--disable-gpu',
        '--force-prefers-reduced-motion'
      ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let combined = ''
      child.stdout.on('data', (chunk) => { combined += chunk })
      child.stderr.on('data', (chunk) => { combined += chunk })
      const timer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        timeoutCleanup = true
        const timeoutError = new Error(`Fixture run timed out:\n${combined.slice(-8000)}`)
        stopOwnedApp(child).then(
          () => reject(timeoutError),
          (error) => {
            stopCleanupFailed = true
            const stopError = error instanceof Error ? error : new Error(String(error))
            reject(new Error(`${timeoutError.message}\nCleanup failed: ${stopError.message}`, { cause: timeoutError }))
          }
        )
      }, 90000)
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (timeoutCleanup) return
        if (code !== 0) {
          reject(new Error(`Fixture run failed (${code ?? signal}):\n${combined.slice(-8000)}`))
          return
        }
        try {
          resolvePromise(JSON.parse(readFileSync(resultsPath, 'utf8')))
        } catch (error) {
          reject(new Error(`Invalid fixture result: ${error instanceof Error ? error.message : String(error)}\n${combined.slice(-8000)}`))
        }
      })
    })
    for (const result of output) {
      console.log(`${result.fixtureId} (${result.theme}, ${result.width}x${result.height}) -> ${result.path}`)
    }
  } finally {
    if (entryDir) {
      if (options.keep) console.log(`kept fixture entry: ${entryDir}`)
      else await rm(entryDir, { recursive: true, force: true })
    }
    if (temp) {
      if (options.keep || stopCleanupFailed) console.log(`kept fixture build: ${temp}`)
      else await rm(temp, { recursive: true, force: true })
    }
  }
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
