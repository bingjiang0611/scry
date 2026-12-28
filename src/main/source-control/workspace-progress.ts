import type {
  WorkspaceCheckoutProgress,
  WorkspacePrepareProgress,
  WorkspacePrepareStage,
  WorkspaceStartSelection
} from '../../shared/workspace-selection'
import type { GitIdentity } from './git'
import { scMessage } from './process'

const MAX_PROGRESS_DETAILS = 40
const CHECKOUT_EMIT_INTERVAL_MS = 80
type ProgressPatch = Partial<Pick<WorkspacePrepareProgress, 'workspacePrepared' | 'checkout' | 'cancellable' | 'message' | 'dependencies'>>

export function createWorkspaceProgressReporter(
  identity: GitIdentity,
  selection: WorkspaceStartSelection,
  onProgress?: (progress: WorkspacePrepareProgress) => void
) {
  if (!onProgress || selection.intent.kind !== 'newWorktree') {
    return {
      stage: (_stage: WorkspacePrepareStage, _patch?: ProgressPatch, _detail?: string) => {},
      detail: (_line: string) => {},
      checkout: (_progress: WorkspaceCheckoutProgress) => {}
    }
  }
  const branch = selection.intent.newBranch
  const baseRef = selection.intent.base.name.replace(/^refs\/(heads|remotes)\//, '')
  let currentStage: WorkspacePrepareStage = 'preparing'
  let workspacePrepared = false
  let dependencies: WorkspacePrepareProgress['dependencies']
  let checkout: WorkspaceCheckoutProgress | undefined
  let cancellable = true
  let message: string | undefined
  const details: string[] = []
  let lastCheckoutEmitAt = 0
  let lastCheckoutPercent = -1

  const pushDetail = (line: string | undefined): void => {
    const clean = line?.trim()
    if (!clean) return
    const bounded = scMessage(clean).slice(0, 300)
    if (details[details.length - 1] === bounded) return
    details.push(bounded)
    if (details.length > MAX_PROGRESS_DETAILS) details.splice(0, details.length - MAX_PROGRESS_DETAILS)
  }

  const emit = (): void => {
    try {
      onProgress({
        operationId: selection.operationId,
        repositoryId: identity.id,
        stage: currentStage,
        workspacePrepared,
        ...(dependencies ? { dependencies: { ...dependencies } } : {}),
        ...(checkout ? { checkout: { ...checkout } } : {}),
        cancellable,
        details: [...details],
        branch,
        baseRef,
        ...(message ? { message } : {}),
        updatedAt: Date.now()
      })
    } catch { /* progress observer failures must never abort workspace preparation */ }
  }

  return {
    stage(
      next: WorkspacePrepareStage,
      patch: ProgressPatch = {},
      detail?: string
    ): void {
      currentStage = next
      if (patch.workspacePrepared !== undefined) workspacePrepared = patch.workspacePrepared
      if (patch.dependencies !== undefined) dependencies = patch.dependencies
      if (patch.checkout !== undefined) checkout = patch.checkout
      if (patch.cancellable !== undefined) cancellable = patch.cancellable
      if (patch.message !== undefined) message = patch.message
      pushDetail(detail)
      emit()
    },
    detail(line: string): void {
      const before = details.length
      pushDetail(line)
      if (details.length !== before) emit()
    },
    checkout(next: WorkspaceCheckoutProgress): void {
      checkout = next
      const now = Date.now()
      const first = lastCheckoutPercent < 0
      const finished = next.percent >= 100
      if (first || finished || (next.percent !== lastCheckoutPercent && now - lastCheckoutEmitAt >= CHECKOUT_EMIT_INTERVAL_MS)) {
        lastCheckoutEmitAt = now
        lastCheckoutPercent = next.percent
        emit()
      }
    }
  }
}
