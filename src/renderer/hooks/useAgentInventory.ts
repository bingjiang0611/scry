import { useCallback, useEffect, useRef, useState } from 'react'
import type { DetectedAgent } from '../env'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { reconcileSelectedAgentId } from './integration-model'

export function useAgentInventory(initialSelectedId: string, sessionId: string | null) {
  const [agents, setAgents] = useState<DetectedAgent[]>([])
  const [agentsHydrated, setAgentsHydrated] = useState(false)
  const [agentsScanning, setAgentsScanning] = useState(true)
  const [selectedId, setSelectedId] = useState(initialSelectedId)
  const [detectionRevision, setDetectionRevision] = useState(0)
  const [agentsScanError, setAgentsScanError] = useState<string | null>(null)
  const selectedSessionRef = useRef(sessionId)
  selectedSessionRef.current = sessionId

  const rescan = useCallback((): void => {
    setAgentsScanning(true)
    setAgentsScanError(null)
    window.scry
      .detect()
      .then((detected) => {
        setAgents(detected)
        // Refresh health without changing a resumed session's runtime.
        setSelectedId((current) => selectedSessionRef.current == null
          ? reconcileSelectedAgentId(current, detected)
          : current)
      })
      .catch((error: unknown) => setAgentsScanError(ipcErrorMessage(error)))
      .finally(() => setAgentsScanning(false))
  }, [])

  const addPiProfile = useCallback(async (): Promise<void> => {
    const added = await window.scry.addPiProfile()
    if (!added) return
    setAgents((current) => [...current.filter((agent) => agent.id !== added.id), added])
    setSelectedId(added.id)
    rescan()
  }, [rescan])

  const removePiProfile = useCallback(async (id: string): Promise<void> => {
    if (id === 'pi:default') return
    await window.scry.removePiProfile(id)
    const remaining = agents.filter((agent) => agent.id !== id)
    setAgents(remaining)
    if (selectedId === id) {
      setSelectedId(remaining.find((agent) => agent.id === 'pi:default')?.id ?? remaining[0]?.id ?? 'claude')
    }
  }, [agents, selectedId])

  useEffect(() => {
    let cancelled = false
    let rescanTimer: number | null = null
    const fast = typeof window.scry.detectFast === 'function' ? window.scry.detectFast() : Promise.resolve([])
    void fast
      .then((detected) => {
        if (cancelled || detected.length === 0) return
        setAgents(detected)
        setSelectedId((current) => reconcileSelectedAgentId(current, detected))
      })
      .catch(() => { })
      .finally(() => {
        if (cancelled) return
        setAgentsHydrated(true)
        // Full descriptor/version probing launches provider processes. Keep it off the critical first-paint path.
        rescanTimer = window.setTimeout(rescan, 400)
      })
    return () => {
      cancelled = true
      if (rescanTimer != null) window.clearTimeout(rescanTimer)
    }
  }, [rescan])

  return {
    agents,
    agentsHydrated,
    agentsScanning,
    selectedId,
    setSelectedId,
    detectionRevision,
    setDetectionRevision,
    agentsScanError,
    rescan,
    addPiProfile,
    removePiProfile
  }
}
