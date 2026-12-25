import type { AgentStartRequest } from '@shared/runtime'
import { attachmentsAfterFailedSubmit, commitDraftOnDispatch, inputAfterFailedSubmit, inputAfterSuccessfulSubmit } from './app-model'
import { attachmentsAfterSuccessfulSubmit, type ComposerDraftAttachment } from './composer-drafts'
import { QUEUE_COPY } from './constants/queue-copy'
import { ipcErrorMessage } from './constants/ipc-error-copy'

type LiveDraft = { input: string; attachments: ComposerDraftAttachment[] }

/** Save the composer text back to the host queue entry it came from. */
export async function editConversationQueueEntry(input: {
  runId: string
  text: string
  getCurrentDraft: () => LiveDraft
  setInput: (value: string) => void
  setError: (message: string | undefined) => void
}): Promise<boolean> {
  const prompt = input.text.trim()
  if (!prompt) return false
  const editQueuedRun = window.scry.editQueuedRun
  if (typeof editQueuedRun !== 'function') { input.setError(QUEUE_COPY.hostQueueUnavailable); return false }
  input.setError(undefined)
  try {
    const answer = await editQueuedRun({ runId: input.runId, prompt })
    if (answer.ok) return true
    input.setError(QUEUE_COPY.hostWriteRefused(answer.reason ?? ''))
  } catch (error) {
    input.setError(ipcErrorMessage(error))
  }
  input.setInput(inputAfterFailedSubmit(input.getCurrentDraft().input, input.text))
  return false
}

/**
 * D1: a message sent while the host is busy is an entry in the host queue. Clearing the
 * composer belongs to the dispatch, so a refused start puts the text and images back.
 */
export async function dispatchConversationQueue(input: {
  request: AgentStartRequest
  text: string
  attachments: ComposerDraftAttachment[]
  preserveDraft?: boolean
  getCurrentDraft: () => LiveDraft
  setInput: (value: string) => void
  setAttachments: (attachments: ComposerDraftAttachment[]) => void
  setError: (message: string | undefined) => void
}): Promise<boolean> {
  const ids = new Set(input.attachments.map((attachment) => attachment.id))
  input.setError(undefined)
  try {
    await commitDraftOnDispatch(async () => { await window.scry.start(input.request) }, () => {
      if (input.preserveDraft) return
      // The round trip is not the user's pause: keep whatever was typed or pasted meanwhile.
      const current = input.getCurrentDraft()
      input.setInput(inputAfterSuccessfulSubmit(current.input, input.text))
      input.setAttachments(attachmentsAfterSuccessfulSubmit(current.attachments, ids))
      for (const attachment of input.attachments) {
        if (attachment.previewUrl.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl)
      }
    })
    return true
  } catch (error) {
    if (!input.preserveDraft) {
      const current = input.getCurrentDraft()
      input.setInput(inputAfterFailedSubmit(current.input, input.text))
      input.setAttachments(attachmentsAfterFailedSubmit(current.attachments, input.attachments))
    }
    input.setError(ipcErrorMessage(error))
    return false
  }
}
