import { afterEach, expect, it, vi } from 'vitest'
import { initializeAppEnvironment } from './app-lifecycle'
import { createWindow, type WindowBootstrapDependencies } from './window'

const app = vi.hoisted(() => ({
  isPackaged: false, commandLine: { appendSwitch: vi.fn(), hasSwitch: () => false },
  once: vi.fn(), on: vi.fn(), requestSingleInstanceLock: vi.fn(() => true), setActivationPolicy: vi.fn()
}))
vi.mock('../shell', () => ({ ensureShellEnv() {} }))
vi.mock('electron', () => ({
  app, dialog: {}, Menu: {}, shell: {},
  BrowserWindow: class {
    show = vi.fn()
    isDestroyed = () => false
    on() {}
    loadFile() {}
    webContents = {
      on() {}, setWindowOpenHandler() {},
      session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
        webRequest: { onBeforeRequest() {}, onHeadersReceived() {} } }
    }
  }
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  app.isPackaged = false
})

it.each([[false, false], [true, false], [true, true]])('shows only explicit interactive dev tests: interactive=%s packaged=%s', (interactive, packaged) => {
  vi.useFakeTimers()
  app.isPackaged = packaged
  vi.stubEnv('SCRY_TEST_APP', '1')
  vi.stubEnv('SCRY_TEST_APP_VISIBLE', interactive ? '1' : undefined)
  let win: ReturnType<WindowBootstrapDependencies['getWindow']> = null
  const getWindow = () => win
  const init = initializeAppEnvironment('/tmp/scry', getWindow)
  expect(init.isOwnedTestApp).toBe(true)
  expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
  const setWindow: WindowBootstrapDependencies['setWindow'] = value => { win = value }
  createWindow({ ...init, __dirname: '/tmp/scry', getWindow, setWindow } as unknown as WindowBootstrapDependencies)
  vi.advanceTimersByTime(2500)
  const visible = interactive && !packaged
  expect(getWindow()!.show).toHaveBeenCalledTimes(visible ? 1 : 0)
  if (process.platform === 'darwin') expect(app.setActivationPolicy).toHaveBeenCalledTimes(visible ? 0 : 1)
})
