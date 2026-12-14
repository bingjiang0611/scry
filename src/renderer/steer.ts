import type { AgentSteerCapability } from '@shared/runtime'
import type { TraceEvent } from '@shared/trace'

/**
 * The live run's own declaration about steering. D1: the queue panel repeats this instead of deciding
 * on its own whether a queued message may interrupt the turn.
 */
export function latestSteerCapability(items: readonly TraceEvent[]): AgentSteerCapability | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const capability = items[index].steerCapability
    if (capability) return capability
  }
  return undefined
}