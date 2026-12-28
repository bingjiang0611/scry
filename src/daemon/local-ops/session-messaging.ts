import type { LocalOpHandler } from '../../main/remote/host-local-ops'
import type {
  SessionMessageGrantDecisionInput,
  SessionMessageSetEnabledInput
} from '../../shared/session-messaging-ipc'
import type { DaemonLocalOpGroup } from './deps'

/**
 * The daemon's answer for the cross-session controls (design §8). Each handler validates its own
 * argument object at this boundary and then delegates to the admin, which writes orchestration
 * commands. A missing admin is `orchestration_unavailable`, the same code the tools use, so the App
 * shows one reason instead of a stack trace.
 */
export const sessionMessagingLocalOps: DaemonLocalOpGroup = (deps) => {
  const admin = () => {
    if (!deps.sessionMessaging) throw new Error('orchestration_unavailable')
    return deps.sessionMessaging
  }

  const objectArg = (args: unknown[]): Record<string, unknown> => {
    if (args.length !== 1) throw new Error('invalid_request')
    const value = args[0]
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_request')
    return value as Record<string, unknown>
  }

  const string = (input: Record<string, unknown>, key: string, max = 512): string => {
    const value = input[key]
    if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new Error('invalid_request')
    return value
  }

  return {
    'sessionMessaging:grants': (async (...args: unknown[]) => {
      const input = objectArg(args)
      if (input.pendingCallers === true) return admin().pendingCallers()
      const owner = 'runId' in input ? { runId: string(input, 'runId') } : string(input, 'sessionKey')
      return admin().grants(owner, 'rootId' in input ? string(input, 'rootId') : undefined)
    }) as LocalOpHandler,

    'sessionMessaging:grantDecision': (async (...args: unknown[]) => {
      const input = objectArg(args)
      const choice = string(input, 'choice', 16)
      if (choice !== 'once' && choice !== 'session' && choice !== 'deny') throw new Error('invalid_request')
      const decision: SessionMessageGrantDecisionInput = {
        requestId: string(input, 'requestId', 128),
        callerSessionKey: string(input, 'callerSessionKey'),
        targetSessionKey: string(input, 'targetSessionKey'),
        choice
      }
      const result = admin().decideGrant(decision)
      if (result.granted) deps.pumpOrchestration?.()
      return result
    }) as LocalOpHandler,

    'sessionMessaging:revoke': (async (...args: unknown[]) => {
      const input = objectArg(args)
      const result = admin().revoke(string(input, 'grantId'))
      if (result.revoked) deps.pumpOrchestration?.()
      return result
    }) as LocalOpHandler,

    'sessionMessaging:setEnabled': (async (...args: unknown[]) => {
      const input = objectArg(args)
      if (typeof input.enabled !== 'boolean') throw new Error('invalid_request')
      const change: SessionMessageSetEnabledInput = {
        sessionKey: string(input, 'sessionKey'),
        enabled: input.enabled
      }
      const result = await admin().setEnabled(change)
      deps.pumpOrchestration?.()
      return result
    }) as LocalOpHandler,

    'sessionMessaging:stopAll': (async (...args: unknown[]) => {
      const input = objectArg(args)
      const result = admin().stopAll(string(input, 'sessionKey'),
        'rootId' in input ? string(input, 'rootId') : undefined,
        'runId' in input ? string(input, 'runId') : undefined)
      if (result.stopped || result.cancelledRunIds.length) deps.pumpOrchestration?.()
      return result
    }) as LocalOpHandler
  } as Record<string, LocalOpHandler>
}
