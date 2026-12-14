import type { DaemonLocalOpGroup } from './deps'
import { readRunIdArgument } from './run-id-argument'

/**
 * D5: rolling a run back rewrites its worktree, so the op refuses anything that is not a plain run
 * id and leaves the decision about which worktrees may be reset to the checkpoint service.
 */
export const checkpointLocalOps: DaemonLocalOpGroup = (deps) => ({
  // D5: a read, so the App can offer the rollback with the host's own reason instead of guessing.
  'agent:runCheckpoint': async (input: unknown) => {
    const runId = readRunIdArgument(input)
    const checkpoints = deps.checkpoints
    if (!checkpoints) throw new Error('checkpoint_unavailable')
    return checkpoints.hasCheckpoint({ runId })
  },
  'agent:rollbackRun': async (input: unknown) => {
    const runId = readRunIdArgument(input)
    const value = (input ?? {}) as { reason?: unknown }
    const checkpoints = deps.checkpoints
    if (!checkpoints) throw new Error('checkpoint_unavailable')
    return checkpoints.rollback({
      runId,
      ...(typeof value.reason === 'string' && value.reason ? { reason: value.reason } : {})
    })
  },
  // G6: 倒回对话 moves the conversation only. Same id rule, so a device cannot name anything else.
  'agent:rewindRun': async (input: unknown) => {
    const runId = readRunIdArgument(input)
    const checkpoints = deps.checkpoints
    if (!checkpoints) throw new Error('checkpoint_unavailable')
    return checkpoints.rewind({ runId })
  }
})
