import type { AgentSteerResult } from './runtime'

const PROVIDER_STEER_CONSUMPTION = Symbol.for('scry.provider-steer-consumption')

type AcceptedSteer = Extract<AgentSteerResult, { status: 'accepted' }>

export function markProviderSteerConsumption(result: AcceptedSteer, consumed: Promise<boolean>): AgentSteerResult {
  Object.defineProperty(result, PROVIDER_STEER_CONSUMPTION, { value: consumed })
  return result
}

export function markProviderSteerConsumed(result: AcceptedSteer): AgentSteerResult {
  return markProviderSteerConsumption(result, Promise.resolve(true))
}

export function providerSteerConsumption(result: AgentSteerResult): Promise<boolean> | undefined {
  if (result.status !== 'accepted') return undefined
  return (result as unknown as Record<symbol, unknown>)[PROVIDER_STEER_CONSUMPTION] as Promise<boolean> | undefined
}
