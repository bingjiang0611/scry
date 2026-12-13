import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactVersion } from '@shared/artifacts'
import { ARTIFACT_COPY as copy } from '../constants/artifact-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'

type Catalog = {
  conversationId: string
  versions?: ArtifactVersion[]
  error?: string
}

export function useArtifacts(conversationId: string | undefined, busy: boolean, visible: boolean) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState<ArtifactVersion>()
  const requests = useRef(0)
  const scope = useRef(0)

  const refresh = useCallback(async () => {
    if (!conversationId) return
    const id = ++requests.current
    try {
      if (!window.scry?.artifactList) throw new Error(copy.upgrade)
      const versions = await window.scry.artifactList(conversationId)
      if (id !== requests.current) return
      setCatalog(previous => {
        const old = previous?.conversationId === conversationId ? previous.versions : undefined
        return old && !previous?.error && old.length === versions.length &&
          old.every((item, i) => item.versionId === versions[i]?.versionId)
          ? previous : { conversationId, versions }
      })
    } catch (error) {
      if (id === requests.current) setCatalog({ conversationId, error: copy.loadError(ipcErrorMessage(error)) })
    }
  }, [conversationId])

  useEffect(() => {
    setAdded(undefined)
    setAdding(false)
    return () => { ++scope.current; ++requests.current }
  }, [conversationId])

  useEffect(() => {
    if (!conversationId) return
    let disposed = false
    let timer: number | undefined
    const check = async (): Promise<void> => {
      if (!document.hidden) await refresh()
      if (busy && !disposed) timer = window.setTimeout(check, 4000)
    }
    const resume = (): void => {
      if (!document.hidden) void refresh()
    }
    void check()
    document.addEventListener('visibilitychange', resume)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [conversationId, refresh, busy, visible])

  const add = useCallback(async (path?: string) => {
    if (!conversationId || adding) return
    const owner = scope.current
    setAdding(true)
    try {
      if (!window.scry?.artifactAdd) throw new Error(copy.upgrade)
      const result = await window.scry.artifactAdd(conversationId, path)
      if (!result || owner !== scope.current) return
      setAdded(result)
      await refresh()
    } catch (error) {
      if (owner === scope.current) {
        setCatalog(previous => ({
          ...(previous?.conversationId === conversationId ? previous : {}),
          conversationId, error: copy.addError(ipcErrorMessage(error))
        }))
      }
    } finally {
      if (owner === scope.current) setAdding(false)
    }
  }, [adding, conversationId, refresh])

  const current = catalog?.conversationId === conversationId ? catalog : undefined
  const count = useMemo(() => new Set(current?.versions?.map(item => item.artifactId)).size, [current])
  return { versions: current?.versions, error: current?.error, count, refresh, add, adding, added }
}
