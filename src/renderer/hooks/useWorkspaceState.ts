import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectMeta } from '../env'
import type { CatalogHealth } from '@shared/provider'
import { ipcErrorMessage } from '../constants/ipc-error-copy'

export function useWorkspaceState() {
  const [cwd, setCwd] = useState<string | null>(null)
  const [recent, setRecent] = useState<string[]>([])
  const [projects, setProjects] = useState<ProjectMeta[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [hydrated, setHydrated] = useState(false)
  const [catalogHealth, setCatalogHealth] = useState<CatalogHealth>({ status: 'ready', source: 'empty' })
  // A failed read is not an empty catalog and not a damaged index file: it keeps its own
  // state so the sidebar can say the read failed instead of "no projects" (B4-L4).
  const [projectsError, setProjectsError] = useState<string | null>(null)
  const [catalogHealthError, setCatalogHealthError] = useState<string | null>(null)
  const projectsRequestSeq = useRef(0)
  const projectsRefresh = useRef({ inFlight: false, pending: false })
  const readCatalogHealth = (): Promise<CatalogHealth> => typeof window.scry.catalogHealth === 'function'
    ? window.scry.catalogHealth()
    : Promise.resolve({ status: 'unavailable', source: 'empty', reason: '当前 preload 未暴露 catalog health' })

  const loadProjects = useCallback((): void => {
    const refresh = projectsRefresh.current
    if (refresh.inFlight) {
      refresh.pending = true
      projectsRequestSeq.current += 1
      return
    }
    refresh.inFlight = true
    const seq = ++projectsRequestSeq.current
    const readProjects = (): Promise<ProjectMeta[]> => Promise.resolve().then(() => window.scry.listProjects())
    void Promise.allSettled([readProjects(), Promise.resolve().then(readCatalogHealth)]).then(([nextProjects, nextHealth]) => {
      refresh.inFlight = false
      if (seq === projectsRequestSeq.current) {
        if (nextProjects.status === 'fulfilled') { setProjects(nextProjects.value); setProjectsError(null) }
        else setProjectsError(ipcErrorMessage(nextProjects.reason))
        if (nextHealth.status === 'fulfilled') { setCatalogHealth(nextHealth.value); setCatalogHealthError(null) }
        else setCatalogHealthError(ipcErrorMessage(nextHealth.reason))
        setHydrated(true)
      }
      if (refresh.pending) {
        refresh.pending = false
        loadProjects()
      }
    })
  }, [])

  const refreshRecent = useCallback((): void => {
    window.scry.recentFolders().then(setRecent, () => undefined)
  }, [])

  const removeRecentFolder = useCallback(async (dir: string): Promise<void> => {
    setRecent(await window.scry.removeRecentFolder(dir))
  }, [])

  const chooseFolder = useCallback(async (): Promise<string | null> => {
    const dir = await window.scry.chooseFolder()
    if (dir) {
      setCwd(dir)
      refreshRecent()
      loadProjects()
    }
    return dir
  }, [loadProjects, refreshRecent])

  useEffect(() => {
    let cancelled = false
    const projectsSeq = ++projectsRequestSeq.current
    // The window can show once projects are known. Recent folders and catalog health
    // only decorate the sidebar/picker, so they settle independently instead of
    // holding back first paint on a slower daemon read.
    void window.scry.listProjects().then(
      (nextProjects) => {
        if (cancelled || projectsSeq !== projectsRequestSeq.current) return
        setProjects(nextProjects)
        setProjectsError(null)
        setHydrated(true)
      },
      (reason) => {
        if (cancelled || projectsSeq !== projectsRequestSeq.current) return
        setProjectsError(ipcErrorMessage(reason))
        setHydrated(true)
      }
    )
    void window.scry.recentFolders().then(
      (nextRecent) => { if (!cancelled) setRecent(nextRecent) },
      () => undefined
    )
    void readCatalogHealth().then(
      (nextHealth) => {
        if (cancelled) return
        setCatalogHealth(nextHealth)
        setCatalogHealthError(null)
      },
      (reason) => { if (!cancelled) setCatalogHealthError(ipcErrorMessage(reason)) }
    )
    return () => {
      cancelled = true
    }
  }, [loadProjects, refreshRecent])

  return {
    cwd,
    setCwd,
    recent,
    projects,
    setProjects,
    activeSessionId,
    setActiveSessionId,
    hydrated,
    catalogHealth,
    catalogHealthError,
    projectsError,
    loadProjects,
    refreshRecent,
    removeRecentFolder,
    chooseFolder
  }
}
