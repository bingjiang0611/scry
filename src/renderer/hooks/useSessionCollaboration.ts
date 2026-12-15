import { useEffect, useRef, useState } from 'react'
import type { CollaborationMember, SessionMessageGrantsResult } from '@shared/session-messaging-ipc'
import type { AppShellProps } from '../app-shell-types'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { COLLABORATION_COPY as COPY } from '../constants/session-messaging-copy'
import { useEventCallback } from './useEventCallback'

type Navigation = Pick<AppShellProps, 'pickConversation' | 'runningRunIds'> & {
  pickSession: AppShellProps['sidebarActions']['onPick']
  showAgents: () => void
  narrow: boolean
  owner?: string
  runId?: string
}

export function useSessionCollaboration({ owner, runId, pickConversation, pickSession, runningRunIds, narrow, showAgents }: Navigation) {
  const key = owner ? `session:${owner}` : runId ? `run:${runId}` : undefined
  const [snapshot, setSnapshot] = useState<{ key: string; data: SessionMessageGrantsResult }>()
  const [failure, setFailure] = useState<{ key: string; message: string }>()
  const [refresh, setRefresh] = useState(0)
  const [stopping, setStopping] = useState(false)
  const jump = useRef<{ target: string; rootId: string }>()
  const pin = useRef<{ key: string; rootId: string }>()
  const generation = useRef(0)
  const reveal = useEventCallback(showAgents)
  const tree = key && snapshot?.key === key ? snapshot.data.collaboration : undefined
  const current = tree ? snapshot?.data.sessionKey : undefined

  useEffect(() => {
    if (pin.current?.key !== key) pin.current = undefined
    if (!key || !window.scry?.sessionMessagingGrants) return
    const address = owner ?? { runId: runId! }
    let sequence = 0
    let members: Set<string> | undefined
    let pinned = jump.current && jump.current.target === owner ? jump.current.rootId : pin.current?.rootId
    const read = async () => {
      const ticket = ++sequence
      try {
        let data = await window.scry.sessionMessagingGrants(address, pinned)
        if (ticket !== sequence) return
        const pending = jump.current
        if (pending && pending.target === data.sessionKey && pending.rootId !== data.collaboration?.rootId && !pinned) {
          data = await window.scry.sessionMessagingGrants(address, pending.rootId)
          if (ticket !== sequence) return
        }
        if (pending && pending.target === data.sessionKey) {
          pinned = data.collaboration?.rootId
          pin.current = pinned ? { key, rootId: pinned } : undefined
          jump.current = undefined
          if (pinned && !narrow) reveal()
        }
        members = new Set(data.collaboration?.members.map(member => member.sessionKey))
        setSnapshot({ key, data })
        setFailure(undefined)
      } catch (error) {
        if (ticket !== sequence) return
        setSnapshot(undefined)
        const message = ipcErrorMessage(error)
        setFailure(!owner && message === 'session_not_found' ? undefined : { key, message })
      }
    }
    const unsubscribe = window.scry.onDataUpdated?.(event => {
      if (event.kind === 'session_messaging' || event.kind === 'resynchronize' || event.kind === 'catalog_recovered') void read()
    })
    const off = window.scry.onCollaborationChanged?.(sessions => {
      if (!members || sessions.some(session => members?.has(session))) void read()
    })
    void read()
    return () => { sequence++; generation.current++; unsubscribe?.(); off?.() }
  }, [key, owner, runId, refresh, narrow, reveal])

  const open = async (member: CollaborationMember) => {
    if (!key || !tree || !member.target || member.sessionKey === current) return
    const token = ++generation.current
    const target = member.target
    const pending = { target: member.sessionKey, rootId: tree.rootId }
    try {
      if (target.kind === 'conversation') {
        const page = await window.scry.conversations.read(target.conversationId)
        if (token !== generation.current) return
        jump.current = pending
        if (!pickConversation(page.summary)) jump.current = undefined
      } else {
        jump.current = pending
        const live = target.runId && runningRunIds.has(target.runId) ? target.runId : undefined
        await pickSession(target.cwd, target.sessionId, member.provider, target.externalSessionId, live, target.profile,
          member.title ?? undefined, target.runId)
      }
    } catch (error) {
      if (jump.current === pending) jump.current = undefined
      if (token === generation.current) setFailure({ key, message: ipcErrorMessage(error) })
    }
  }
  const stop = async () => {
    if (!tree?.pending || !key || !current || stopping || !window.confirm(COPY.confirm(tree.pending))) return
    setStopping(true)
    try {
      const result = await window.scry.sessionMessagingStopAll(current, tree.rootId)
      if (!result.stopped) throw new Error(result.reason ?? COPY.stopFailed)
      setRefresh(n => n + 1)
    } catch (error) {
      setFailure({ key, message: ipcErrorMessage(error) })
    } finally {
      setStopping(false)
    }
  }
  return { tree, current, open, stop, stopping, error: failure?.key === key ? failure?.message : undefined, showAgents }
}

export type CollaborationControls = ReturnType<typeof useSessionCollaboration>
