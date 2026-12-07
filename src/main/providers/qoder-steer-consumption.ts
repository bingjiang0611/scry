import type { AgentSteerInput, AgentSteerResult } from '../../shared/runtime'
import { markProviderSteerConsumption } from '../../shared/steer-consumption'

export function createQoderSteerConsumption() {
  const pending = new Map<string, (consumed: boolean) => void>()
  return {
    recorded(messageId: string): void {
      const resolve = pending.get(messageId)
      if (!resolve) return
      pending.delete(messageId)
      resolve(true)
    },
    settle(): void {
      for (const resolve of pending.values()) resolve(false)
      pending.clear()
    },
    steer(input: AgentSteerInput, admit: () => AgentSteerResult): AgentSteerResult {
      let resolveRecorded!: (consumed: boolean) => void
      const recorded = new Promise<boolean>((resolve) => { resolveRecorded = resolve })
      pending.set(input.messageId, resolveRecorded)
      try {
        const admission = admit()
        if (admission.status !== 'accepted') {
          pending.delete(input.messageId)
          return admission
        }
        return markProviderSteerConsumption(admission, recorded)
      } catch (error) {
        pending.delete(input.messageId)
        throw error
      }
    }
  }
}
