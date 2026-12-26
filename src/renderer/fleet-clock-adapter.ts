import { previewOccurrences } from '@shared/fleet-clock'
import type { ScheduleTrigger } from '@shared/fleet'

export type FleetPreviewResult =
  | { status: 'ok'; occurrences: number[] }
  | { status: 'failed' }

export const FLEET_PREVIEW_COUNT = 4

/** Uses the shared clock contract so previews match what the scheduler will actually run. */
export function previewFleetTrigger(trigger: ScheduleTrigger, afterMs: number, count = FLEET_PREVIEW_COUNT): FleetPreviewResult {
  try {
    return { status: 'ok', occurrences: previewOccurrences(trigger, afterMs, count) }
  } catch {
    return { status: 'failed' }
  }
}
