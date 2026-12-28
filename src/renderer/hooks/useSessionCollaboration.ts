import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@shared/conversation-api'
import type { CollaborationMember, SessionMessageGrantsResult } from '@shared/session-messaging-ipc'
import type { AppShellProps } from '../app-shell-types'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { COLLABORATION_COPY as COPY } from '../constants/session-messaging-copy'
import { useEventCallback } from './useEventCallback'
import { withConversationDelegations } from '../collaboration-model'

export type CollaborationOpenTarget = Pick<CollaborationMember, 'sessionKey' | 'provider' | 'title' | 'target'> & { rootId?: string }

export interface CollaborationStopRequest {
  rootId: string
  runId?: string
}

type Navigation = Pick<AppShellProps, 'pickConversation' | 'runningRunIds'> & {
  conversations?: readonly ConversationSummary[]
  pickSession: AppShellProps['sidebarActions']['onPick']
  showAgents: () => void
  hidePanel: () => void
  restoreSplit: () => void
  narrow: boolean
  owner?: string
  runId?: string
}

export function useSessionCollaboration({ owner, runId, conversations = [], pickConversation, pickSession, runningRunIds, narrow, showAgents, hidePanel, restoreSplit }: Navigation) {
  const key = owner ? `session:${owner}` : runId ? `run:${runId}` : undefined
  const [snapshot, setSnapshot] = useState<{ key: string; data: SessionMessageGrantsResult }>()
  const [failure, setFailure] = useState<{ key: string; message: string }>()
  const [stopFailure, setStopFailure] = useState<{ key: string; message: string }>()
  const [refresh, setRefresh] = useState(0)
  const [stopping, setStopping] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const [requestedRoot, setRequestedRoot] = useState<{ key: string; rootId: string }>()
  const jump = useRef<{ target: string; rootId: string }>()
  const pin = useRef<{ key: string; rootId: string }>()
  const generation = useRef(0)
  const reveal = useEventCallback(showAgents)
  const hide = useEventCallback(hidePanel)
  const restore = useEventCallback(restoreSplit)
  const data = key && snapshot?.key === key ? snapshot.data : undefined
  const rawTree = data?.collaboration
  const tree = useMemo(() => withConversationDelegations(rawTree, conversations), [rawTree, conversations])
  const current = tree && data ? data.sessionKey : undefined
  const disabled = data?.enabled === false
  const selecting = requestedRoot !== undefined && requestedRoot.key === key &&
    pin.current?.key === key && pin.current.rootId === requestedRoot.rootId &&
    tree?.rootId !== requestedRoot.rootId

  useEffect(() => {
    if (pin.current?.key !== key) {
      pin.current = undefined
      setRequestedRoot(previous => previous?.key === key ? previous : undefined)
    }
    if (!key || !window.scry?.sessionMessagingGrants) return
    const address = owner ?? { runId: runId! }
    let sequence = 0
    let watched: Set<string> | undefined
    let pinned = jump.current && jump.current.target === owner ? jump.current.rootId : pin.current?.rootId
    const read = async () => {
      const ticket = ++sequence
      try {
        let data = await window.scry.sessionMessagingGrants(address, pinned)
        if (ticket !== sequence) return
        if (pinned && !data.collaboration) {
          pin.current = undefined
          setRequestedRoot(undefined)
          pinned = undefined
          data = await window.scry.sessionMessagingGrants(address)
          if (ticket !== sequence) return
        }
        const pending = jump.current
        if (pending && pending.target === data.sessionKey && pending.rootId !== data.collaboration?.rootId && !pinned) {
          data = await window.scry.sessionMessagingGrants(address, pending.rootId)
          if (ticket !== sequence) return
        }
        if (pending && pending.target === data.sessionKey) {
          pinned = data.collaboration?.rootId
          pin.current = pinned ? { key, rootId: pinned } : undefined
          jump.current = undefined
          setRequestedRoot(undefined)
          if (narrow) hide()
          else {
            restore()
            if (pinned) reveal()
          }
        } else if (pinned && data.collaboration?.rootId === pinned) {
          setRequestedRoot(previous => previous?.key === key && previous.rootId === pinned ? undefined : previous)
        }
        watched = data.collaboration ? new Set([
          ...data.collaboration.members.map(member => member.sessionKey),
          ...data.collaboration.roots.flatMap(root => root.sessionKeys)
        ]) : undefined
        setSnapshot({ key, data })
        setFailure(undefined)
      } catch (error) {
        if (ticket !== sequence) return
        watched = undefined
        setSnapshot(undefined)
        const message = ipcErrorMessage(error)
        setFailure(!owner && message === 'session_not_found' ? undefined : { key, message })
      }
    }
    const unsubscribe = window.scry.onDataUpdated?.(event => {
      if (event.kind === 'session_messaging' || event.kind === 'resynchronize' || event.kind === 'catalog_recovered') void read()
    })
    const off = window.scry.onCollaborationChanged?.(sessions => {
      if (!watched || sessions.some(session => watched?.has(session))) void read()
    })
    void read()
    return () => { sequence++; generation.current++; unsubscribe?.(); off?.() }
  }, [key, owner, runId, refresh, narrow, reveal, hide, restore])

  const open = async (member: CollaborationOpenTarget) => {
    if (!key || !tree || !member.target || member.sessionKey === current) return
    const token = ++generation.current
    const target = member.target
    const pending = { target: member.sessionKey, rootId: member.rootId ?? tree.rootId }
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
  const selectRoot = (nextRootId: string) => {
    if (!key || !tree || nextRootId === tree.rootId) return
    pin.current = { key, rootId: nextRootId }
    setRequestedRoot({ key, rootId: nextRootId })
    setRefresh(n => n + 1)
  }
  const stop = async (targets?: readonly CollaborationStopRequest[]) => {
    if (!key || !current || !tree || stopping || selecting ||
        (pin.current?.key === key && pin.current.rootId !== tree.rootId)) return
    const requests = targets?.length ? targets : tree.pending ? [{ rootId: tree.rootId }] : []
    if (requests.length === 0) return
    setStopping(true)
    try {
      let stopError: string | null = null
      for (const request of requests) {
        const result = await window.scry.sessionMessagingStopAll(current, request.rootId, request.runId)
        if (!result.stopped && !stopError) stopError = result.reason ?? COPY.stopFailed
      }
      if (stopError) setStopFailure({ key, message: stopError })
      else setStopFailure(undefined)
    } catch (error) {
      setStopFailure({ key, message: ipcErrorMessage(error) })
    } finally {
      setRefresh(n => n + 1)
      setStopping(false)
    }
  }
  const enable = async () => {
    if (!key || !data || !disabled || enabling) return
    setEnabling(true)
    try {
      await window.scry.sessionMessagingSetEnabled({ sessionKey: data.sessionKey, enabled: true })
      setSnapshot(previous => previous?.key === key ? { ...previous, data: { ...previous.data, enabled: true } } : previous)
      setRefresh(n => n + 1)
    } catch (error) {
      setFailure({ key, message: ipcErrorMessage(error) })
    } finally {
      setEnabling(false)
    }
  }
  return { tree, current, open, selectRoot, selecting, stop, stopping, disabled, enable, enabling,
    error: failure?.key === key ? failure?.message : stopFailure?.key === key ? stopFailure?.message : undefined, showAgents }
}

export type CollaborationControls = ReturnType<typeof useSessionCollaboration>
