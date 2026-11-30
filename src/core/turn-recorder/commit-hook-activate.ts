import { join } from 'node:path'
import type { RecorderEnablement } from './config.js'
import { commitHookEnv, resolveCommitHookActivation } from './commit-hook-grant.js'
import { configuredCommitHook, configuredCommitHookFingerprint } from './commit-hook-process.js'
import { establishDeliveryBaseline } from './commit-delivery-baseline.js'
import { appendRotatingLog } from './io.js'
import { describeErrorForLog, readHealth, updateHealth } from './store.js'

export async function activatedCommitHookEnv(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  env: NodeJS.ProcessEnv
): Promise<NodeJS.ProcessEnv> {
  try {
    const activation = await resolveCommitHookActivation(enablement.workspaceRoot, enablement.config, env)
    if (activation.status === 'bundle-invalid') {
      await appendRotatingLog(
        join(enablement.dataRoot, 'logs', 'recorder.log'),
        `${new Date().toISOString()} ERROR commit hook not activated (${activation.status}): ${activation.detail}`
      ).catch(() => undefined)
    }
    return commitHookEnv(activation, env)
  } catch {
    return env
  }
}

export async function commitDeliveryBaseline(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  env: NodeJS.ProcessEnv
): Promise<((sequence: number) => Promise<void>) | undefined> {
  const hookEnv = await activatedCommitHookEnv(enablement, env)
  try {
    if (!await configuredCommitHook(hookEnv)) return undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await appendRotatingLog(
      join(enablement.dataRoot, 'logs', 'recorder.log'),
      `${new Date().toISOString()} ERROR commit hook unresolved; delivery baseline not established: ${message}`
    ).catch(() => undefined)
    return undefined
  }
  const fingerprint = configuredCommitHookFingerprint(hookEnv)
  return async (sequence: number): Promise<void> => {
    let result: Awaited<ReturnType<typeof establishDeliveryBaseline>>
    try {
      result = await establishDeliveryBaseline(enablement.dataRoot, fingerprint, sequence)
    } catch (failure) {
      throw new Error(`delivery baseline could not be written: ${failure instanceof Error ? failure.message : String(failure)}`)
    }
    const { error, unreadable } = result
    if (unreadable) {
      const at = new Date().toISOString()
      const message = 'delivery checkpoint is unreadable; records keep committing and delivery stays stopped until it is repaired'
      const previous = (await readHealth(enablement.dataRoot).catch(() => null))?.deliveryCheckpointFailures ?? 0
      if (previous === 0) {
        await appendRotatingLog(join(enablement.dataRoot, 'logs', 'recorder.log'), `${at} ERROR ${message}`).catch(() => undefined)
      }
      await updateHealth(enablement.dataRoot, {
        lastError: { at, message },
        increment: { deliveryCheckpointFailures: 1 }
      }).catch(() => undefined)
      return
    }
    if (!error) return
    const at = new Date().toISOString()
    const message = `delivery baseline adoption failed; continuing at the previous confirmed position: ${describeErrorForLog(error)}`
    await appendRotatingLog(join(enablement.dataRoot, 'logs', 'recorder.log'), `${at} ERROR ${message}`).catch(() => undefined)
    await updateHealth(enablement.dataRoot, {
      lastError: { at, message },
      increment: { deliveryBaselineFailures: 1 }
    }).catch(() => undefined)
  }
}