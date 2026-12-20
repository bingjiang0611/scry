import { DevCliError, EXIT_CONFLICT } from './protocol.mjs'
import { managedInstance, liveDaemon, assertDaemonIdle, stopInstanceProcesses, resumeOfflineDaemon } from './daemon.mjs'
import { resumeOfflineApp } from './app.mjs'
import { isIdentityAlive, saveInstance } from './registry.mjs'
import { readRuntimeSnapshot } from './runtime-env.mjs'

/** @type {import('./db.mjs').LifecycleHooks} */
export const offlineLifecycle = {
  async stopDaemon(target) {
    const record = managedInstance(target)
    const before = liveDaemon(record).daemon
    // Pause the App (including its supervisor) too, so it cannot reopen the database during capture.
    if (!before) throw conflict('daemon_identity_unverified', 'No verified daemon to stop')
    if (record.state === 'app-crashed' || record.state === 'renderer-crashed' || (record.kind === 'app' && !isIdentityAlive(record.app))) {
      throw conflict('app_offline_state_conflict', 'Restore the App before taking it offline')
    }
    readRuntimeSnapshot(record)
    await assertDaemonIdle(record, false)
    if (liveDaemon(record).daemon?.identityKey !== before.identityKey) {
      throw conflict('daemon_identity_unverified', 'Daemon changed while checking active runs')
    }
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

/** @param {string} code @param {string} message @param {unknown} [details] */
function conflict(code, message, details) {
  return new DevCliError(message, { code, exitCode: EXIT_CONFLICT, details })
}
