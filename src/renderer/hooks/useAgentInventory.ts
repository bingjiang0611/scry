import { useCallback, useEffect, useRef, useState } from 'react'
import { isPiAgentProfileId } from '@shared/runtime'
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
  const scanRevision = useRef(0)
  const selectedSessionRef = useRef(sessionId)
  selectedSessionRef.current = sessionId

  const rescan = useCallback((): void => {
    const revision = ++scanRevision.current
    setAgentsScanning(true)
    setAgentsScanError(null)
    window.scry
      .detect()
      .then((detected) => {
        if (revision !== scanRevision.current) return
        setAgents(detected)
        // Refresh health without changing a resumed session's runtime.
        setSelectedId((current) => selectedSessionRef.current == null
          ? reconcileSelectedAgentId(current, detected)
          : current)
      })
      .catch((error: unknown) => {
        if (revision === scanRevision.current) setAgentsScanError(ipcErrorMessage(error))
      })
      .finally(() => {
        if (revision === scanRevision.current) setAgentsScanning(false)
      })
  }, [])

  const addPiProfile = useCallback(async (): Promise<void> => {
    const added = await window.scry.addPiProfile()
    if (!added) return
    setAgents((current) => [...current.filter((agent) => agent.id !== added.id), added])
    setSelectedId(added.id)
    rescan()
  }, [rescan])

  const removePiProfile = useCallback(async (id: string): Promise<void> => {
    if (!agents.some(agent => agent.registrationId === id || (agent.id === id && isPiAgentProfileId(id)))) return
    try {
      await window.scry.removePiProfile(id)
      setAgents(current => current.filter(agent => (agent.registrationId ?? agent.id) !== id))
      // An explicit Rotom registration can shadow a separate historical Pi registration.
      rescan()
    } catch (error) {
      setAgentsScanError(ipcErrorMessage(error))
    }
  }, [agents, rescan])

  useEffect(() => {
    let cancelled = false
    const revision = scanRevision.current
    let rescanTimer: number | null = null
    const fast = typeof window.scry.detectFast === 'function' ? window.scry.detectFast() : Promise.resolve([])
    void fast
      .then((detected) => {
        if (cancelled || revision !== scanRevision.current || detected.length === 0) return
        setAgents(detected)
        setSelectedId((current) => reconcileSelectedAgentId(current, detected))
      })
      .catch(() => { })
      .finally(() => {
        if (cancelled) return
        setAgentsHydrated(true)
        if (revision !== scanRevision.current) return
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
