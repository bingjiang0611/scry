import { useEffect, useRef, useState } from 'react'
import type { ProviderId } from '@shared/provider'
import type { ProjectChatTask } from '@shared/project-chat'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { PROJECT_CHAT_COPY as copy } from '../constants/project-chat-copy'
import { watchProjectChat, type OpenProjectChat, type ProjectChatRead } from '../project-chat'
import { ProjectChatSummary } from './ProjectChatSummary'

export function LocalProjectChatSummary({ cwd, rootId, providerId, onOpen }: {
  cwd: string
  rootId: string
  providerId?: ProviderId
  onOpen: OpenProjectChat
}) {
  const [result, setResult] = useState<ProjectChatRead>()
  const [openError, setOpenError] = useState<string>()
  const refresh = useRef<() => void>()
  useEffect(() => {
    const observer = watchProjectChat({ cwd, rootId }, setResult)
    refresh.current = observer.refresh
    return () => {
      observer.close()
      refresh.current = undefined
    }
  }, [cwd, rootId])
  const open = (task: ProjectChatTask) => {
    setOpenError(undefined)
    void onOpen(cwd, { rootId, task }).catch(error => setOpenError(ipcErrorMessage(error)))
  }
  return <ProjectChatSummary snapshot={result && 'snapshot' in result ? result.snapshot : undefined}
    providerId={providerId} onOpenTask={open} onRefresh={() => { setOpenError(undefined); refresh.current?.() }}
    error={result && 'error' in result ? copy.summaryFailed(ipcErrorMessage(result.error)) : openError} />
}
