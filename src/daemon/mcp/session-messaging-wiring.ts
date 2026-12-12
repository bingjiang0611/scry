import { randomUUID } from 'node:crypto'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import type { SubscribeHub } from '../../host-runtime/orchestration/subscribe-hub'
import type { AgentPermissionMode } from '../../shared/runtime'
import { sendSessionMessage } from '../session-messaging'
import { createCapabilitiesToolGroup } from './groups/capabilities'
import { createSessionToolGroup } from './groups/session'
import type { SessionMessageCommands } from './groups/session-ports'
import { createSessionToolSource } from './groups/session-source'
import type { ToolGroupRegistry } from './tool-group'

/**
 * W32-C: the session group only exists once the daemon has an orchestration authority, because
 * every read, every wake and every send goes through that sink. Registration is therefore a step
 * the injection service retries until the authority is there, not a construction-time constant.
 */
export interface SessionMessagingAuthority {
  sink: EventSink
  subscribeHub: Pick<SubscribeHub, 'commitSeq' | 'waitForWake'>
}

/** The groups a Provider session needs before it can reach another session at all. */
export const SESSION_MESSAGING_GROUPS: readonly string[] = ['session', 'capabilities']

export function registerSessionMessagingGroups(
  groups: ToolGroupRegistry,
  authority: () => SessionMessagingAuthority | undefined
): boolean {
  const live = authority()
  if (!live) return false
  const source = createSessionToolSource({
    db: live.sink.handle.db,
    commit: {
      commitSeq: () => live.subscribeHub.commitSeq,
      waitForWake: (timeoutMs, signal) => live.subscribeHub.waitForWake(timeoutMs, signal)
    }
  })
  groups.register(createSessionToolGroup({ source, commands: sessionMessageCommands(authority) }))
  groups.register(
    createCapabilitiesToolGroup({
      orchestration: () => ({ available: true }),
      groups: () => groups.list()
    })
  )
  return true
}

/**
 * Steering and stopping a live turn belong to run-control, which this endpoint does not hold. The
 * send path reports `steerSupported: false`, so a busy target queues instead of pretending to
 * steer, and an explicit steer or interrupt fails with a stated reason instead of a fake success.
 */
function sessionMessageCommands(authority: () => SessionMessagingAuthority | undefined): SessionMessageCommands {
  const sinkOf = (): EventSink => {
    const live = authority()
    if (!live) throw new Error('orchestration_unavailable')
    return live.sink
  }
  const permissionModeOf = (runId: string): AgentPermissionMode =>
    sinkOf().getRun(runId)?.permissionMode ?? 'default'
  return {
    send: ({ caller, request }) =>
      sendSessionMessage(
        { caller, request },
        {
          sink: sinkOf(),
          now: () => Date.now(),
          newRunId: () => randomUUID(),
          callerPermissionMode: permissionModeOf,
          steer: async () => {
            throw new Error('steer_unsupported')
          },
          steerSupported: () => false,
          stop: () => false
        }
      ),
    interrupt: async () => ({
      status: 'rejected',
      code: 'orchestration_unavailable',
      message: '会话中断还没有接到 run-control'
    })
  }
}
