import { pruneOrchestrationInDb, type PruneReport } from '../host-runtime/orchestration/orchestration-retention'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { resumeBodyErasure } from '../host-runtime/orchestration/event-sink-maintenance'
import { reconcileCatalogMetadataFromProjection } from './orchestration-catalog-reconcile'

export interface OrchestrationMaintenanceOptions {
  sink: EventSink
  intervalMs?: number
  eventRetentionMs?: number
  now?: () => number
  log?: (line: string) => void
  userDataDir?: string
}

export interface OrchestrationMaintenance {
  /** Runs one retention pass immediately; safe to call concurrently with the interval. */
  runOnce(): PruneReport | undefined
  stop(): void
}

const DEFAULT_INTERVAL_MS = 6 * 3_600_000

/**
 * B2: scheduled retention. One pass per interval, never overlapping, and skipped while the sink
 * is fenced or closing so pruning can never race a writer that already failed.
 */
export function startOrchestrationMaintenance(options: OrchestrationMaintenanceOptions): OrchestrationMaintenance {
  const now = options.now ?? Date.now
  const runOnce = (): PruneReport | undefined => {
    if (!options.sink.handle.db.open || options.sink.isWriteIndeterminate()) return undefined
    try {
      const report = pruneOrchestrationInDb(options.sink.handle.db, {
        now: now(),
        ...(options.eventRetentionMs === undefined ? {} : { eventRetentionMs: options.eventRetentionMs })
      })
      const erasure = resumeBodyErasure(options.sink.handle.db, options.sink.bodyStore, {
        canWrite: () => !options.sink.isWriteIndeterminate() && options.sink.handle.db.open
      })
      if (erasure.error) throw new Error(erasure.error)
      options.log?.(
        `daemon.orchestration-retention events=${report.deletedEvents} outbox=${report.deletedOutbox} ` +
          `inline=${report.clearedInlineBodies} bodies=${report.queuedBodyErasures} erased=${erasure.erased}`
      )
      if (options.userDataDir) {
        try {
          const reconciled = reconcileCatalogMetadataFromProjection(options.sink, options.userDataDir)
          if (reconciled.updated > 0) {
            options.log?.(`daemon.catalog-metadata-reconciled updated=${reconciled.updated} source=maintenance`)
          }
        } catch (error) {
          options.log?.(`daemon.catalog-metadata-reconcile-failed source=maintenance ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return report
    } catch (error) {
      // R13: a prune that failed with a fatal IO error leaves the committed state unknowable, so it
      // fences the store like every other writer instead of being logged and forgotten.
      if (options.sink.fenceOnFatal(error)) {
        options.log?.(`daemon.orchestration-retention-fenced ${(error as Error)?.message ?? String(error)}`)
        return undefined
      }
      options.log?.(`daemon.orchestration-retention-failed ${(error as Error)?.message ?? String(error)}`)
      return undefined
    }
  }

  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    try {
      runOnce()
    } finally {
      running = false
    }
  }, Math.max(60_000, options.intervalMs ?? DEFAULT_INTERVAL_MS))
  timer.unref()
  return {
    runOnce,
    stop: () => clearInterval(timer)
  }
}

/** B2: `intervalMs: null` disables the timer (tests drive retention passes explicitly). */
export function maybeStartOrchestrationMaintenance(
  options: Omit<OrchestrationMaintenanceOptions, 'intervalMs'> & { maintenanceIntervalMs?: number | null }
): OrchestrationMaintenance | undefined {
  const intervalMs = options.maintenanceIntervalMs
  if (intervalMs === null) return undefined
  const { maintenanceIntervalMs: _ignored, ...rest } = options
  return startOrchestrationMaintenance(intervalMs === undefined ? rest : { ...rest, intervalMs })
}
