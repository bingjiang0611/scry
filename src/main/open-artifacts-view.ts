import { randomUUID } from 'node:crypto'
import { session, WebContentsView, type BrowserWindow, type Rectangle } from 'electron'
import { showArtifactView } from './artifact-preview'
import { editorRequests, type EditorPage } from './open-artifacts-runtime'

export function showEditor(
  window: BrowserWindow, token: string, bounds: Rectangle, open: () => Promise<EditorPage>
): Promise<void> {
  const partition = session.fromPartition('scry-editor-' + randomUUID(), { cache: false })
  partition.setPermissionCheckHandler(() => false)
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  partition.setDevicePermissionHandler(() => false)
  partition.setDisplayMediaRequestHandler((_request, reply) => reply({}))
  partition.on('will-download', event => event.preventDefault())
  const view = new WebContentsView({
    webPreferences: {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      webviewTag: false, devTools: false, spellcheck: false, navigateOnDragDrop: false, disableDialogs: true,
      disableHtmlFullscreenWindowResize: true, focusOnNavigation: false, backgroundThrottling: false
    }
  })
  const contents = view.webContents
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-prevent-unload', event => event.preventDefault())
  return showArtifactView(window, token, bounds, view, {
    async editor() {
      const page = await open()
      if (contents.isDestroyed()) return
      const allows = editorRequests(page)
      partition.webRequest.onBeforeRequest((request, reply) => {
        reply({ cancel: !allows(request.url, request.resourceType === 'mainFrame') })
      })
      try {
        await contents.loadURL(page.url)
      } catch {
        // Chromium load errors may contain the single-use view ticket.
        throw new Error('无法加载本机编辑器，请重新打开作品')
      }
    }
  })
}
