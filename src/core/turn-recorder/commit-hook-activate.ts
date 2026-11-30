import { join } from 'node:path'
import type { RecorderEnablement } from './config.js'
import { commitHookEnv, resolveCommitHookActivation } from './commit-hook-grant.js'
import { configuredCommitHook, configuredCommitHookFingerprint } from './commit-hook-process.js'
import { establishDeliveryBaseline } from './commit-delivery-ledger.js'
import { appendRotatingLog } from './io.js'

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
  return (sequence: number) => establishDeliveryBaseline(enablement.dataRoot, fingerprint, sequence)
}