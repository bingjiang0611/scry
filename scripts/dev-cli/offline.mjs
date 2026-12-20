import { DevCliError, EXIT_CONFLICT } from './protocol.mjs'
import { managedInstance, liveDaemon, assertDaemonIdle, stopInstanceProcesses, resumeOfflineDaemon } from './daemon.mjs'
import { resumeOfflineApp } from './app.mjs'
import { isIdentityAlive, saveInstance } from './registry.mjs'
import { cdpDeadline, connectCdp, rendererEvaluator, waitForTarget } from './observer.mjs'
import { validateRuntimeSnapshot } from './runtime-env.mjs'
/** @typedef {import('./daemon.mjs').Managed & {rendererCrashTimeOrigin?: number}} RecoverableInstance */

/** @type {import('./db.mjs').LifecycleHooks} */
export const offlineLifecycle = {
  async stopDaemon(target) {
    let record = /** @type {RecoverableInstance} */ (managedInstance(target))
    const before = liveDaemon(record).daemon
    // Pause the App (including its supervisor) too, so it cannot reopen the database during capture.
    if (!before) throw conflict('daemon_identity_unverified', 'No verified daemon to stop')
    if (record.state === 'app-crashed' || (record.kind === 'app' && !isIdentityAlive(record.app))) {
      throw conflict('app_offline_state_conflict', 'Restore the App before taking it offline')
    }
    validateRuntimeSnapshot(record)
    const recoveringRenderer = record.state === 'renderer-crashed'
    if (recoveringRenderer && !(await rendererRecovered(record))) {
      throw conflict('app_offline_state_conflict', 'Restore the renderer before taking the App offline')
    }
    await assertDaemonIdle(record, false)
    if (liveDaemon(record).daemon?.identityKey !== before.identityKey) {
      throw conflict('daemon_identity_unverified', 'Daemon changed while checking active runs')
    }
    if (record.kind === 'app' && !isIdentityAlive(record.app)) {
      throw conflict('app_offline_state_conflict', 'App exited while checking active runs')
    }
    if (recoveringRenderer) record = saveInstance(record.repoRoot, { ...record, state: 'ready', rendererCrashTimeOrigin: undefined })
    const cleanup = await stopInstanceProcesses(record)
    if (cleanup.status !== 'stopped') throw conflict('daemon_stop_unverified', 'Could not verify daemon shutdown', cleanup)
    saveInstance(record.repoRoot, { ...record, state: 'starting', owner: undefined })
  },
  async startDaemon(target) {
    const record = managedInstance(target)
    if (record.kind === 'app') await resumeOfflineApp(record)
    else await resumeOfflineDaemon(record)
  }
}

/** @param {RecoverableInstance} record */
async function rendererRecovered({ cdpPort, rendererCrashTimeOrigin }) {
  if (!cdpPort || !Number.isFinite(rendererCrashTimeOrigin)) return false
  try {
    const { page } = await cdpDeadline(waitForTarget(cdpPort, undefined, 3000), 3000)
    const cdp = connectCdp(page.webSocketDebuggerUrl)
    try {
      const evaluate = rendererEvaluator(cdp)
      return await cdpDeadline(evaluate(`(async () => performance.timeOrigin > ${rendererCrashTimeOrigin} &&
        typeof window.scry?.activeRuns === 'function' && Array.isArray(await window.scry.activeRuns()))()`), 3000) === true
    } finally { cdp.close() }
  } catch { return false }
}

/** @param {string} code @param {string} message @param {unknown} [details] */
function conflict(code, message, details) {
  return new DevCliError(message, { code, exitCode: EXIT_CONFLICT, details })
}
