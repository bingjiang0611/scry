// node_modules/.bin/electron scripts/overview-panel.bench.cjs [path-to-baseline-checkout] [turn-count]
// Each sample gets a new renderer. The switch case starts on an unrelated, one-turn session.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir, loadavg } = require('node:os')
const { join, resolve } = require('node:path')
const { app, BrowserWindow } = require('electron')
const { buildSync } = require('esbuild')

const count = Number(process.argv[3] ?? 100)
assert(Number.isSafeInteger(count) && count > 0)
const dir = mkdtempSync(join(tmpdir(), 'scry-overview-'))
for (const name of ['home', 'userData', 'sessionData']) app.setPath(name, dir)
app.on('window-all-closed', () => {})

function bundle(name, root) {
  buildSync({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { OverviewPanel } from './src/renderer/components/OverviewPanel'
      import './src/renderer/styles.css'
      import './src/renderer/session-evidence.css'
      import './src/renderer/codex-alignment.css'
      import { sessionEvidenceTurns } from ${JSON.stringify(join(__dirname, 'fixtures/session-evidence.ts'))}

      const turns = sessionEvidenceTurns(${count})
      const root = createRoot(document.querySelector('#root'))
      function render(sessionId, turns) {
        flushSync(() => root.render(<OverviewPanel turns={turns} busy={false} sessionId={sessionId}
          selected={null} usage={null} stats={null} onSelect={() => {}} />))
      }
      window.openPrevious = () => render('earlier', [{
        runId: 'earlier', done: true, userText: 'Read the README', items: [
          { runId: 'earlier', id: 'read', kind: 'tool', stage: 'tool:Read', filePath: '/other/README.md',
            fileOp: 'read', tool: 'Read', ts: '2026-10-01T00:30:00Z' },
          { runId: 'earlier', id: 'done', kind: 'harness', stage: 'result', tokensIn: 120,
            tokensOut: 35, ts: '2026-10-01T00:30:01Z' }
        ]
      }])
      window.openLong = () => {
        // A reused document has no second FCP. Observe the first new turn's text in both cases.
        const observer = new PerformanceObserver(list => {
          const entry = list.getEntries().find(e => e.identifier === 'first-turn')
          if (entry) {
            window.turnPaint = entry.renderTime
            observer.disconnect()
          }
        })
        observer.observe({ type: 'element' })
        const start = performance.now()
        render('test', turns)
        const tab = document.querySelector('#overview-session-tab').getBoundingClientRect()
        const layoutMs = performance.now() - start
        document.querySelector('.turn-call-preview').setAttribute('elementtiming', 'first-turn')
        return { start, layoutMs, x: tab.x + tab.width / 2, y: tab.y + tab.height / 2 }
      }
    ` },
    bundle: true, minify: true, format: 'esm', jsx: 'automatic', tsconfig: join(root, 'tsconfig.web.json'),
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' }, outfile: join(dir, name + '.js')
  })
  writeFileSync(join(dir, name + '.html'), `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; font-src 'self' data:; img-src 'self' data:; style-src 'self' 'unsafe-inline'">
    <link rel="stylesheet" href="${name}.css"><div id="root"></div><script type="module" src="${name}.js"></script>`)
}

const frames = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
async function measure(name, mode) {
  const win = new BrowserWindow({ show: false, width: 900, height: 1000,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  try {
    const wc = win.webContents
    await win.loadFile(join(dir, name + '.html'))
    wc.debugger.attach('1.3')
    const read = expression => wc.executeJavaScript(expression)
    if (mode === 'switch') {
      await read('openPrevious()')
      await read(frames)
      assert.equal(await read("document.querySelector('.turn-call-preview').innerText"), 'Read the README')
    }
    const { start, layoutMs, x, y } = await read('openLong()')
    const top = await read(`[document.querySelector('.overview-metric-grid').innerText,
      ...Array.from(document.querySelectorAll('.turn-call-row')).filter(el => el.getBoundingClientRect().top < innerHeight)
        .map(el => [el.innerText, el.querySelectorAll('button').length])]`)
    assert(top.length > 1 && top.slice(1).every(([, buttons]) => buttons === 7))
    await read(frames)
    const pixels = createHash('sha256').update((await wc.capturePage()).toPNG()).digest('hex')
    const turnPaint = await read(`new Promise(resolve => {
      const limit = performance.now() + 5000
      function check() {
        if (window.turnPaint || performance.now() > limit) resolve(window.turnPaint)
        else requestAnimationFrame(check)
      }
      check()
    })`)
    assert(turnPaint >= start, 'No paint timestamp for the new turn')
    assert.equal(await read("document.querySelector('[elementtiming=first-turn]').innerText"), 'Update module 0')
    await read(`window.addEventListener('click', () => {
      const start = performance.now()
      const panel = document.querySelector('#overview-session-panel')
      const observer = new MutationObserver(() => {
        if (panel.hidden) return
        observer.disconnect()
        panel.querySelector('.filerow:last-child').getBoundingClientRect()
        window.tabMs = performance.now() - start
      })
      observer.observe(panel, { attributes: true })
    }, { capture: true, once: true })`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
    }
    await read(frames)
    const { turns, coverage, files, tabMs, fcp } = await read(`({
      turns: document.querySelectorAll('.turn-call-open').length,
      coverage: document.querySelector('.covrow').innerText,
      files: Array.from(document.querySelectorAll('#overview-file-footprint .filerow'), el => [el.title, el.textContent]),
      tabMs: window.tabMs, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime
    })`)
    assert.equal(turns, count)
    assert.equal(files.length, count * 11)
    assert(coverage.includes(`${count * 8}/${count * 10}`) && coverage.includes(`${count * 2} 无先读证据`) && tabMs > 0)
    const evidence = createHash('sha256').update(JSON.stringify({ top, coverage, files })).digest('hex')
    return { turns, layoutMs, tabMs, turnPaintMs: turnPaint - start, paintMs: mode === 'cold' && fcp >= start ? fcp - start : null, pixels, evidence }
  } finally {
    win.destroy()
  }
}

app.whenReady().then(async () => {
  const names = ['current']
  bundle('current', resolve(__dirname, '..'))
  if (process.argv[2]) {
    bundle('baseline', resolve(process.argv[2]))
    names.push('baseline')
  }
  let reference
  for (const mode of ['cold', 'switch']) {
    for (let i = -1; i < 5; i++) {
      for (const name of i % 2 ? names : [...names].reverse()) {
        const result = await measure(name, mode)
        reference ??= result.evidence
        assert.equal(result.evidence, reference)
        console.log(JSON.stringify({ mode, name, warmup: i < 0, ...result, load: loadavg()[0] }))
      }
    }
  }
}).then(() => app.quit(), error => { console.error(error); app.exit(1) })
app.on('quit', () => rmSync(dir, { recursive: true, force: true }))
