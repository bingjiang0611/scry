import { clipboard, ipcMain, type BrowserWindow } from 'electron'
import { registerTrustCheckedListener, registerTrustedIpcHandler } from '../../src/main/ipc-trust'
import { writeClipboardText } from '../../src/main/clipboard-text'
import { configureRendererPermissions } from '../../src/main/renderer-security'

export function registerMetaPromptsFixtureIpc(win: BrowserWindow, rendererUrl: string): void {
  configureRendererPermissions(win.webContents.session, rendererUrl)
  registerTrustedIpcHandler(ipcMain, 'desktopRemote:list', () => win, rendererUrl, () => [])
  registerTrustedIpcHandler(ipcMain, 'app:copyText', () => win, rendererUrl, (_event, text: unknown) => writeClipboardText(text, clipboard))
  // The App preload exposes the whole scry surface; a channel this fixture leaves unregistered
  // would reject in the renderer and break the page before its own assertions run. These use the
  // trust-checked listener directly: the daemon gate would replace them with its own error.
  registerTrustCheckedListener(ipcMain, 'sessionMessaging:grants', () => win, rendererUrl, (_event, args: unknown) => {
    const input = (args ?? {}) as { pendingCallers?: boolean; sessionKey?: string; runId?: string }
    if (input.pendingCallers) return []
    return { sessionKey: input.sessionKey ?? input.runId ?? '', grants: [], pending: 0, enabled: true, requests: [] }
  })
  registerTrustCheckedListener(ipcMain, 'sessionMessaging:grantDecision', () => win, rendererUrl, () => ({ granted: false, reason: 'fixture has no daemon' }))
  registerTrustCheckedListener(ipcMain, 'sessionMessaging:revoke', () => win, rendererUrl, () => ({ revoked: false, reason: 'fixture has no daemon' }))
  registerTrustCheckedListener(ipcMain, 'sessionMessaging:setEnabled', () => win, rendererUrl, (_event, input: unknown) => ({
    enabled: Boolean((input as { enabled?: boolean } | undefined)?.enabled), revokedGrants: 0, revokedCredentials: 0
  }))
  registerTrustCheckedListener(ipcMain, 'sessionMessaging:stopAll', () => win, rendererUrl, () => ({ stopped: false, cancelledRunIds: [], reason: 'fixture has no daemon' }))
}
