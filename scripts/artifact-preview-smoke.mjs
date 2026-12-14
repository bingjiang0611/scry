import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'

async function exercise() {
  const assert = require('node:assert/strict')
  const { pathToFileURL } = require('node:url')
  const { createServer } = require('node:http')
  const { once } = require('node:events')
  const { app, BrowserWindow, nativeImage, webContents } = require('electron')
  const { captureArtifact, showArtifact, moveArtifact, hideArtifact } = require('./src/main/artifact-preview')
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  require('./scripts/hidden-electron-windows.cjs')(app)
  await app.whenReady()

  const owner = new BrowserWindow({ show: false, width: 860, height: 650 })
  await owner.loadURL('data:text/html,Owner')
  const hits = []
  const server = createServer((req, res) => { hits.push(req.url); res.end('should not load') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = 'http://127.0.0.1:' + server.address().port
  const source = `<style>body{margin:0;background:black}@media(min-width:400px){body{background:white}}</style>
    <button id="click" style="display:block;width:80px;height:50px" onclick="this.textContent='yes'">no</button>
    <img src="${address}/image">
    <script>window.done = fetch('${address}/fetch').then(() => 'online', () => 'offline')</script>`
  const rect = { x: 220, y: 60, width: 580, height: 420 }
  for (const width of [320, 480]) {
    const badge = '<span style="position:absolute;top:0;left:0;width:24px;height:24px;background:red"></span>'
    const { src: png, hits } = await captureArtifact(source + badge, width, 240)
    assert.ok(hits.some(hit => hit.selector === '#click' && hit.x >= 24))
    assert.ok(!hits.some(hit => hit.x < 24 && hit.y < 24), 'occluded button must not contribute an element hint')
    const image = nativeImage.createFromDataURL(png)
    assert.deepEqual(image.getSize(), { width, height: 240 })
    assert.deepEqual([...image.toBitmap().subarray(-4)], width === 320 ? [0, 0, 0, 255] : [255, 255, 255, 255])
  }
  await assert.rejects(captureArtifact(source, 9000, 240), /宽度/)
  await assert.rejects(showArtifact(owner, 'invalid', async () => ({ content: source }), { ...rect, y: 0 }), /区域/)
  console.log('Preview screen sizes and selectors passed')
  for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 840 }]) {
    await showArtifact(owner, 'board', async () => ({
      content: source + '<script>window.initial = [innerWidth,innerHeight]</script>', size
    }), rect)
    const [board] = owner.contentView.children
    const dimensions = () => board.webContents.executeJavaScript('[...window.initial,innerWidth,innerHeight]')
    const expected = [size.width, size.height, size.width, size.height]
    assert.deepEqual(await dimensions(), expected)
    moveArtifact(owner, 'board', { ...rect, width: 340 })
    assert.deepEqual(await dimensions(), expected)
    assert.ok(board.getBounds().width <= 340 && board.getBounds().height <= rect.height)
    hideArtifact(owner, 'board')
  }
  const stale = showArtifact(owner, 'stale', async () => ({ content: source }), rect)
  hideArtifact(owner, 'stale')
  await stale
  assert.equal(owner.contentView.children.length, 0)
  await showArtifact(owner, 'one', async () => ({ content: source + `<iframe src="${address}/frame"></iframe>` }), rect)
  const [view] = owner.contentView.children
  assert.deepEqual(view.getBounds(), rect)
  const wc = view.webContents
  assert.notEqual(wc.session, owner.webContents.session)
  const evalPage = js => wc.executeJavaScript(js)
  assert.deepEqual(await evalPage('[typeof require, typeof process, typeof scry, typeof RTCPeerConnection, typeof print, self.origin]'),
    ['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'null'])
  assert.equal(await evalPage('window.done'), 'offline')
  assert.equal(await evalPage('window.open("' + address + '/popup") === null'), true)
  const local = pathToFileURL(__filename).href
  assert.equal(await evalPage('fetch(' + JSON.stringify(local) + ').then(() => true, () => false)'), false)
  assert.equal(await evalPage('document.elementFromPoint(24,14)?.id'), 'click')
  const clicked = evalPage(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("Preview did not receive native input")), 5000)
    const button = document.querySelector('button')
    button.addEventListener('click', event => resolve([event.isTrusted,button.textContent]))
  })`)
  await evalPage('true')
  for (const type of ['mouseDown', 'mouseUp']) {
    wc.sendInputEvent({ type, x: 24, y: 14, button: 'left', clickCount: 1 })
  }
  assert.deepEqual(await clicked, [true, 'yes'])
  console.log('Preview native input passed')
  const original = wc.getURL()
  const attempted = once(wc, 'will-frame-navigate')
  await evalPage('location.href="' + address + '/navigate"')
  const [navigation] = await attempted
  assert.equal(navigation.defaultPrevented, true)
  moveArtifact(owner, 'one', { ...rect, width: 410 })
  moveArtifact(owner, 'stale', rect)
  hideArtifact(owner, 'stale')
  assert.equal(view.getBounds().width, 410)
  assert.equal(wc.getURL(), original)
  assert.deepEqual(hits, [])
  hideArtifact(owner, 'one')
  assert.equal(owner.contentView.children.length, 0)
  await showArtifact(owner, 'two', async () => ({ content: source }), rect)
  await owner.loadURL('data:text/html,Reloaded')
  assert.equal(owner.contentView.children.length, 0)
  await showArtifact(owner, 'three', async () => ({ content: source }), rect)
  const closed = Promise.all(webContents.getAllWebContents().map(c => once(c, 'destroyed')))
  owner.destroy()
  await closed
  assert.equal(webContents.getAllWebContents().filter(c => !c.isDestroyed()).length, 0)
  server.close()
  console.log('SCRY_ARTIFACT_PREVIEW_SMOKE=passed')
  app.exit(0)
}

const temp = mkdtempSync(join(tmpdir(), 'scry-artifacts-'))
try {
  const outfile = join(temp, 'fixture.cjs')
  buildSync({
    stdin: {
      contents: '(' + exercise.toString() + ')().catch(error => { console.error(error); require("electron").app.exit(1) })',
      resolveDir: process.cwd()
    },
    bundle: true, platform: 'node', external: ['electron'], outfile
  })
  execFileSync(createRequire(import.meta.url)('electron'), ['--user-data-dir=' + temp, outfile], {
    stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, HOME: temp }
  })
} finally {
  rmSync(temp, { force: true, recursive: true })
}
