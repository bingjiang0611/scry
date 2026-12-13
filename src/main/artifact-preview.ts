import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserWindow, session, WebContentsView, type Rectangle, type Session, type WebContents } from 'electron'
import { artifactSize, type ArtifactSize, type ArtifactCapture } from '../shared/artifacts'

const scheme = 'scry-artifact'
const pending = new Map<string, { html: string; owner: number }>()
let isolated: Session | undefined

// This response has an opaque origin. Nothing in the workspace is served as a URL.
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': [
    'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    "img-src data: blob:", "font-src data:", "media-src data: blob:", "base-uri 'none'", "form-action 'none'",
    "frame-ancestors 'none'", "frame-src 'none'", "worker-src 'none'", "connect-src 'none'"
  ].join('; '),
  'Cache-Control': 'no-store',
  'X-DNS-Prefetch-Control': 'off',
  'Referrer-Policy': 'no-referrer'
}

// WebRTC does not go through connect-src. Remove it before any page script runs.
const lockdown = `<!doctype html><script>
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'print']) {
    Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false })
  }
  Object.defineProperty(HTMLInputElement.prototype, 'showPicker', { value: undefined, configurable: false, writable: false })
  window.addEventListener('drop', event => { event.preventDefault(); event.stopImmediatePropagation() }, true)
  window.addEventListener('click', event => {
    if (event.composedPath().some(node => node instanceof HTMLInputElement && node.type === 'file')) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }, true)
  document.currentScript.remove()
</script>`

function previewSession(): Session {
  if (isolated) return isolated
  const partition = session.fromPartition('scry-artifact-' + randomUUID(), { cache: false })
  partition.setPermissionCheckHandler(() => false)
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  partition.setDevicePermissionHandler(() => false)
  partition.setDisplayMediaRequestHandler((_request, reply) => reply({}))
  partition.on('will-download', event => event.preventDefault())
  partition.enableNetworkEmulation({ offline: true })
  partition.webRequest.onBeforeRequest((details, reply) => {
    const allowed = details.resourceType === 'mainFrame'
      ? details.webContentsId !== undefined && pending.get(details.url)?.owner === details.webContentsId
      : /^(data|blob):/.test(details.url)
    reply({ cancel: !allowed })
  })
  partition.protocol.handle(scheme, request => {
    const entry = pending.get(request.url)
    if (!entry) return new Response(null, { status: 404 })
    pending.delete(request.url)
    return new Response(lockdown + entry.html, { headers })
  })
  isolated = partition
  return partition
}

function preferences() {
  return {
    session: previewSession(), contextIsolation: true, nodeIntegration: false, sandbox: true,
    webSecurity: true, webviewTag: false, devTools: false, spellcheck: false, navigateOnDragDrop: false,
    disableDialogs: true, disableHtmlFullscreenWindowResize: true, focusOnNavigation: false
  }
}

function isolate(contents: WebContents) {
  contents.setAudioMuted(true)
  contents.setIgnoreMenuShortcuts(true)
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.on('will-frame-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.on('will-prevent-unload', event => event.preventDefault())
}

async function load<T>(contents: WebContents, html: string, read: () => Promise<T>): Promise<T> {
  const url = scheme + '://preview/' + randomUUID()
  pending.set(url, { html, owner: contents.id })
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      contents.loadURL(url).then(read),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('作品预览超时')), 12_000)
      })
    ])
  } finally {
    clearTimeout(timer)
    pending.delete(url)
  }
}

const active = new WeakMap<BrowserWindow, {
  token: string
  view: WebContentsView
  move: (bounds: Rectangle) => void
  dispose: () => void
  suspend: () => void
}>()
const closingEditors = new Set<Promise<void>>()

export async function drainArtifactViews(window: BrowserWindow | null) {
  if (window) active.get(window)?.dispose()
  await Promise.all(closingEditors)
}

function available(window: BrowserWindow, bounds: Rectangle): Rectangle {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) ||
      bounds.x < 0 || bounds.y < 36 || bounds.width < 1 || bounds.height < 1) {
    throw new Error('作品预览区域无效')
  }
  const factor = window.webContents.getZoomFactor()
  const [width, height] = window.getContentSize()
  const x = Math.round(bounds.x * factor)
  const y = Math.round(bounds.y * factor)
  const w = Math.min(width - x, Math.round(bounds.width * factor))
  const h = Math.min(height - y, Math.round(bounds.height * factor))
  if (y < 36 || w < 1 || h < 1) throw new Error('作品预览区域无效')
  return { x, y, width: w, height: h }
}

export function hideArtifact(window: BrowserWindow, token: string, temporary = false): void {
  const current = active.get(window)
  if (current?.token !== token) return
  if (temporary) current.suspend()
  else current.dispose()
}

export function moveArtifact(window: BrowserWindow, token: string, bounds: Rectangle): void {
  const current = active.get(window)
  if (current?.token !== token) return
  try {
    current.move(bounds)
  } catch (error) {
    current.dispose()
    throw error
  }
}

export async function showArtifact(
  window: BrowserWindow, token: string, html: () => Promise<{ content: string; size?: ArtifactSize | undefined }>, bounds: Rectangle
): Promise<void> {
  return showArtifactView(window, token, bounds, new WebContentsView({ webPreferences: preferences() }), { html })
}

export async function showArtifactView(
  window: BrowserWindow, token: string, bounds: Rectangle, view: WebContentsView,
  source: { html: () => Promise<{ content: string; size?: ArtifactSize }> } | { editor: () => Promise<void> }
): Promise<void> {
  active.get(window)?.dispose()
  const editor = 'editor' in source
  const parent = window.webContents
  const contents = view.webContents
  const dispose = () => {
    if (active.get(window)?.view !== view) return
    active.delete(window)
    window.off('closed', dispose)
    parent.off('did-start-navigation', navigate)
    parent.off('render-process-gone', dispose)
    if (!window.isDestroyed()) window.contentView.removeChildView(view)
    if (contents.isDestroyed()) return
    // SDK 0.27 debounces saves up to 700 ms. Keep the detached page and its
    // service alive together, including when Quit follows a tab/window close.
    if (editor && loaded) {
      const closing = delay(1500).then(() => {
        closingEditors.delete(closing)
        if (!contents.isDestroyed()) contents.close()
      })
      closingEditors.add(closing)
    } else contents.close()
  }
  const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (details.isMainFrame && !details.isSameDocument) dispose()
  }
  let frame: ArtifactSize | undefined
  let loaded = false
  let suspended = false
  const move = (next: Rectangle) => {
    bounds = next
    const box = available(window, bounds)
    suspended = false
    if (!loaded) return
    view.setVisible(true)
    if (!frame) return view.setBounds(box)
    const scale = Math.min(1, box.width / frame.width, box.height / frame.height)
    const width = Math.max(1, Math.round(frame.width * scale))
    const height = Math.max(1, Math.round(frame.height * scale))
    view.setBounds({ x: box.x + Math.floor((box.width - width) / 2), y: box.y, width, height })
    contents.enableDeviceEmulation({
      screenPosition: 'desktop', screenSize: frame, viewSize: frame, viewPosition: { x: 0, y: 0 },
      deviceScaleFactor: 0, scale
    })
  }
  const suspend = () => {
    suspended = true
    view.setVisible(false)
  }
  active.set(window, { token, view, move, dispose, suspend })
  window.once('closed', dispose)
  parent.on('did-start-navigation', navigate)
  parent.once('render-process-gone', dispose)
  contents.once('render-process-gone', dispose)
  contents.once('destroyed', dispose)
  try {
    view.setBounds(available(window, bounds))
    if ('editor' in source) {
      await source.editor()
    } else {
      isolate(contents)
      const snapshot = await source.html()
      if (active.get(window)?.view !== view) return
      frame = snapshot.size && artifactSize(snapshot.size)
      // Let startup scripts see the design viewport before scaling the attached view.
      if (frame) view.setBounds({ x: 0, y: 0, ...frame })
      await load(contents, snapshot.content, async () => undefined)
    }
    if (active.get(window)?.view !== view) return
    loaded = true
    if (!suspended) move(bounds)
    window.contentView.addChildView(view)
    // A WebContentsView attached to a hidden window on macOS otherwise receives no
    // animation frames, even with backgroundThrottling disabled at construction.
    if (editor && !window.isVisible()) contents.setBackgroundThrottling(false)
  } catch (error) {
    if (active.get(window)?.view !== view) return
    dispose()
    throw error
  }
}

let running = 0
const waiting: Array<() => void> = []

async function snapshot<T>(html: string, width: number, height: number, read: (contents: WebContents) => Promise<T>): Promise<T> {
  artifactSize({ width, height })
  // Two bounded surfaces at a time, even if several workbenches request the same boards.
  if (waiting.length >= 12) throw new Error('待预览画板过多，请稍后重试')
  if (running >= 2) await new Promise<void>(resolve => waiting.push(resolve))
  else running++
  let surface: BrowserWindow | undefined
  try {
    // On macOS a hidden child WebContentsView has no compositor surface.
    surface = new BrowserWindow({
      width, height, show: false, frame: false, useContentSize: true, enableLargerThanScreen: true,
      focusable: false, skipTaskbar: true, webPreferences: { ...preferences(), backgroundThrottling: false }
    })
    const contents = surface.webContents
    isolate(contents)
    return await load(contents, html, async () => {
      await contents.executeJavaScriptInIsolatedWorld(1001, [{
        code: 'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))'
      }])
      return read(contents)
    })
  } finally {
    if (surface && !surface.isDestroyed()) surface.destroy()
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

export function captureArtifact(html: string, width: number, height: number): Promise<ArtifactCapture> {
  return snapshot(html, width, height, async contents => {
    const collect = (): Promise<ArtifactCapture['hits']> => contents.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(() => {
        const hits = []
        if (!document.querySelector('[id]')) return hits
        const step = Math.max(8, Math.ceil(Math.max(innerWidth, innerHeight) / 48))
        for (let y = step / 2; y < innerHeight; y += step) {
          for (let x = step / 2; x < innerWidth; x += step) {
            const id = document.elementFromPoint(x, y)?.id
            if (id && id.length <= 80 && /^[a-zA-Z_][a-zA-Z_0-9-]*$/.test(id)) hits.push({ x, y, selector: '#' + id })
          }
        }
        return hits
      })()`
    }])
    const before = await collect()
    const image = await contents.capturePage()
    if (image.isEmpty()) throw new Error('画板截图为空')
    const size = image.getSize()
    const output = size.width === width && size.height === height ? image : image.resize({ width, height })
    const after = await collect()
    const hits = JSON.stringify(before) === JSON.stringify(after) ? after : []
    return { src: 'data:image/png;base64,' + output.toPNG().toString('base64'), hits }
  })
}
