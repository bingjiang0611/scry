import { useCallback, useEffect, useRef, useState } from 'react'
import type { QoderAuthAccessSnapshot } from '@shared/qoder-auth-access'
import { providerIdForAgentId } from '@shared/runtime-provider'
import type { ComposerAttentionItem } from '../components/chat-view/composer-attention'
import { QODER_AUTH_COPY } from '../constants/qoder-auth-copy'

export function qoderAuthAccessAttention(
  snapshot: QoderAuthAccessSnapshot | null,
  options: { checking: boolean; onOpenSettings: () => void; onRecheck: () => void }
): ComposerAttentionItem | undefined {
  if (!snapshot || snapshot.status !== 'denied') return undefined
  return {
    key: 'qoder-auth-access',
    tone: 'warn',
    priority: 2,
    highRisk: true,
    role: 'status',
    title: QODER_AUTH_COPY.title,
    detail: QODER_AUTH_COPY.detail(snapshot.canOpenSystemSettings, snapshot.credentialPath),
    className: 'qoder-auth-access',
    ...(snapshot.canOpenSystemSettings
      ? { action: { label: QODER_AUTH_COPY.openSettings, primary: true, onClick: options.onOpenSettings } }
      : {}),
    secondaryActions: [
      {
        label: options.checking ? QODER_AUTH_COPY.checking : QODER_AUTH_COPY.recheck,
        onClick: options.onRecheck,
        disabled: options.checking
      }
    ]
  }
}

/**
 * Qoder's saved login lives in another app's data on macOS. Probe it when Qoder is selected
 * so the OS permission prompt happens at the point of use; when it is denied, the composer
 * offers the exact Settings pane and re-checks after the user returns to the window.
 */
export function useQoderAuthAccess(agentId: string, enabled: boolean): ComposerAttentionItem | undefined {
  const active = enabled && providerIdForAgentId(agentId) === 'qoder'
  const [snapshot, setSnapshot] = useState<QoderAuthAccessSnapshot | null>(null)
  const [checking, setChecking] = useState(false)
  const mounted = useRef(true)
  const generation = useRef(0)
  const latestRequest = useRef(0)

  const probe = useCallback(async (): Promise<void> => {
    if (!active) return
    const api = window.scry?.qoderAuthAccess
    if (typeof api !== 'function') return
    const request = ++latestRequest.current
    const currentGeneration = generation.current
    setChecking(true)
    try {
      const next = await api()
      if (mounted.current && request === latestRequest.current && currentGeneration === generation.current) {
        setSnapshot(next)
      }
    } catch {
      // A stale preload or a failed probe leaves the previous snapshot as the best evidence.
    } finally {
      if (mounted.current && request === latestRequest.current && currentGeneration === generation.current) {
        setChecking(false)
      }
    }
  }, [active])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    generation.current += 1
    if (!active) {
      setSnapshot(null)
      setChecking(false)
      return
    }
    void probe()
    const recheckOnReturn = (): void => { void probe() }
    window.addEventListener('focus', recheckOnReturn)
    document.addEventListener('visibilitychange', recheckOnReturn)
    return () => {
      window.removeEventListener('focus', recheckOnReturn)
      document.removeEventListener('visibilitychange', recheckOnReturn)
    }
  }, [active, probe])

  const openSettings = useCallback((): void => {
    const open = window.scry?.openFilesAndFoldersSettings
    if (typeof open === 'function') void open().catch(() => undefined)
  }, [])

  if (!active) return undefined
  return qoderAuthAccessAttention(snapshot, {
    checking,
    onOpenSettings: openSettings,
    onRecheck: () => { void probe() }
  })
}
