import { join } from 'node:path'
import type { RecorderEnablement } from './config.js'
import { commitHookEnv, resolveCommitHookActivation } from './commit-hook-grant.js'
import { configuredCommitHook, configuredCommitHookFingerprint } from './commit-hook-process.js'
import { establishDeliveryBaseline, UNREADABLE_CHECKPOINT_REMEDIATION } from './commit-delivery-baseline.js'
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
    const { error, status } = result
    const at = new Date().toISOString()
    const unreadableSince = (await readHealth(enablement.dataRoot).catch(() => null))?.deliveryCheckpointUnreadableSince
    if (status === 'unreadable') {
      const message = `delivery checkpoint is unreadable; delivery stays stopped until it is repaired: ${UNREADABLE_CHECKPOINT_REMEDIATION}`
      if (!unreadableSince) {
        await appendRotatingLog(join(enablement.dataRoot, 'logs', 'recorder.log'), `${at} ERROR ${message}`).catch(() => undefined)
      }
      await updateHealth(enablement.dataRoot, {
        deliveryCheckpointUnreadableSince: unreadableSince ?? at,
        lastError: { at, message },
        increment: { deliveryCheckpointFailures: 1 }
      }).catch(() => undefined)
      return
    }
    if (unreadableSince) {
      const message = status === 'absent'
        ? `delivery checkpoint was unreadable since ${unreadableSince} and is now missing, so the baseline is rebuilt and the records committed since then are not delivered: ${UNREADABLE_CHECKPOINT_REMEDIATION}`
        : `delivery checkpoint is readable again after being unreadable since ${unreadableSince}; delivery resumes from its position and the records that stayed pending are delivered`
      await appendRotatingLog(join(enablement.dataRoot, 'logs', 'recorder.log'), `${at} ${status === 'absent' ? 'WARN' : 'INFO'} ${message}`).catch(() => undefined)
      await updateHealth(enablement.dataRoot, { deliveryCheckpointUnreadableSince: undefined }).catch(() => undefined)
    }
    if (!error) return
    const message = `delivery baseline adoption failed; continuing at the previous confirmed position: ${describeErrorForLog(error)}`
    await appendRotatingLog(join(enablement.dataRoot, 'logs', 'recorder.log'), `${at} ERROR ${message}`).catch(() => undefined)
    await updateHealth(enablement.dataRoot, {
      lastError: { at, message },
      increment: { deliveryBaselineFailures: 1 }
    }).catch(() => undefined)
  }
}