import { useEffect, useState } from 'react'
import type { DesktopRemoteContext } from '@shared/desktop-remote'
import { hostQueueEntries } from '@shared/host-queue'
import { bridge, errorText } from '../components/DesktopRemote'
import { hostQueueItems } from './host-queue-model'
import type { HostQueueState } from './useHostQueue'

/**
 * D1: the desktop remote reads the host's queue instead of keeping one of its own. The host already
 * publishes every run row it holds, so this is a read over that stream: the device shows the entries
 * the Mac App shows, in the host's order.
 *
 * Read-only: releasing, reordering or editing an entry is the host owner's decision, and a device that
 * offered it would claim control it does not have. The host says when its runs changed, and only then
 * is the read repeated — polling here would invent a queue that is not the host's.
 */
export function useRemoteHostQueue(
  connectionId: string,
  context: DesktopRemoteContext | undefined,
  connected: boolean
): HostQueueState {
  const [state, setState] = useState<HostQueueState>({ status: 'idle', items: [] })
  const [revision, setRevision] = useState(0)
  const cwd = context?.cwd
  const providerId = context?.providerId
  const agentProfileId = context?.agentProfileId
  const externalSessionId = context?.externalSessionId
  const projectChat = context?.projectChat
  useEffect(() => {
    const unsubscribe = window.scry.onDesktopRemoteUpdate?.((update) => {
      if (update.connectionId === connectionId && (update.runs || update.stale)) setRevision((value) => value + 1)
    })
    return unsubscribe
  }, [connectionId])
  useEffect(() => {
    // The queue belongs to one session: an answer for another scope must not be shown as this one's.
    if (!connected || !cwd || !providerId || (!externalSessionId && !projectChat)) {
      setState({ status: 'idle', items: [] })
      return
    }
    let live = true
    const scope: DesktopRemoteContext = { cwd, providerId, ...(projectChat ? { projectChat } : { externalSessionId }),
      ...(agentProfileId ? { agentProfileId } : {}) }
    void bridge().queue(connectionId, scope).then(
      (answer) => {
        if (live) setState({ status: 'ready', items: hostQueueItems(hostQueueEntries(answer.rows)) })
      },
      (reason: unknown) => {
        if (live) setState({ status: 'unavailable', items: [], reason: errorText(reason) })
      }
    )
    return () => { live = false }
  }, [connected, connectionId, cwd, providerId, agentProfileId, externalSessionId, projectChat, revision])
  return state
}
