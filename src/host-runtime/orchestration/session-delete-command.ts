import type { EventSink } from './event-sink'
import type { DeleteSessionOutcome } from './event-sink-maintenance'
import type { OrchestrationCommand } from './orchestrator-commands'

export function executeSessionDeleteCommand(
  sink: EventSink,
  command: Extract<OrchestrationCommand, { type: 'session.delete' }>
): DeleteSessionOutcome {
  const session = sink.getSession(command.payload.sessionKey)
  if (session?.cwd !== null && session?.cwd !== undefined && session.cwd !== command.payload.cwd) {
    return { status: 'not_present' }
  }
  return sink.deleteSession({
    sessionKey: command.payload.sessionKey,
    cwd: command.payload.cwd,
    actor: command.actor,
    scope: command.scope,
    at: command.at,
    ...(command.payload.unboundRunIds ? { unboundRunIds: command.payload.unboundRunIds } : {}),
    ...(command.payload.nativeIdentity ? { nativeIdentity: command.payload.nativeIdentity } : {}),
    ...(command.payload.nativeSource ? { nativeSource: command.payload.nativeSource } : {}),
    commandId: command.commandId,
    payloadSha256: command.payloadSha256
  })
}
