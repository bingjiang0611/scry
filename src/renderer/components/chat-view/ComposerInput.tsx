import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { ChatViewProps } from './types'
import { Icon } from '../primitives/Icon'
import { QUEUE_COPY } from '../../constants/queue-copy'
import { workspaceCopy } from '../../constants/workspace-copy'
import { imageFilesFromClipboardData, composerEnterConfirmsIme, navigateComposerHistory } from './composer-utils'
import { Notice } from '../primitives/Notice'
import { Button } from '../primitives/Button'

type ComposerInputProps = Pick<ChatViewProps,
  'composerNotice'
  | 'onCancelQueuedPromptEdit'
  | 'onInput'
  | 'onPasteImages'
  | 'onPasteClipboardImage'
  | 'onRemoveDraftAttachment'
  | 'onRetryDetection'
  | 'detectionRetrying'
  | 'onHideSlash'
  | 'onSlashSel'
  | 'onPickSlash'
> & {
  textareaRef: RefObject<HTMLTextAreaElement>
  input: string
  draftAttachments: ChatViewProps['draftAttachments']
  sendBlockedReason: string | null
  composerStatus: string | null
  composerError: string | null
  detectionIssue: string | null
  sessionLoading: boolean
  editingQueuedIndex: number
  /** The hint for the entry being edited; it names whichever queue owns that entry. */
  editingHint: string | null
  resetPromptHistory: () => void
  onSend: () => void
  slashOpen: boolean
  slashMatches: ReturnType<typeof import('./composer-utils').filterSlashCommands>
  slashSel: number
  slashLoading?: boolean
  slashCmds?: ChatViewProps['slashCmds']
  slashReason?: string | null
  promptHistory: string[]
  historyNavigation: { scopeKey?: string; history: string[]; position: number } | null
  promptHistoryRef: { current: { scopeKey?: string; history: string[]; position: number } | null }
  composerScopeKey?: string
  workspaceSetupActive?: boolean
}

export function ComposerInput({
  textareaRef,
  input,
  draftAttachments,
  composerNotice,
  onCancelQueuedPromptEdit,
  onInput,
  onPasteImages,
  onPasteClipboardImage,
  onRemoveDraftAttachment,
  onRetryDetection,
  detectionRetrying,
  sendBlockedReason,
  composerStatus,
  composerError,
  detectionIssue,
  sessionLoading,
  editingQueuedIndex,
  editingHint,
  resetPromptHistory,
  onSend,
  slashOpen,
  slashMatches,
  slashSel,
  promptHistory,
  historyNavigation,
  promptHistoryRef,
  composerScopeKey,
  workspaceSetupActive = false,
  onHideSlash,
  onSlashSel,
  onPickSlash
}: ComposerInputProps) {
  const compositionActiveRef = useRef(false)
  const compositionEndedAtRef = useRef(Number.NEGATIVE_INFINITY)
  useEffect(() => {
    const node = textareaRef.current
    if (!node) return
    node.style.height = 'auto'
    if (input.length === 0) {
      node.style.removeProperty('height')
      return
    }
    node.style.height = `${Math.min(node.scrollHeight, 180)}px`
  }, [input, textareaRef])
  return <>
        {draftAttachments.length > 0 && (
          <div className="draft-attachments" aria-label="已粘贴图片">
            {draftAttachments.map((attachment) => (
              <div className="draft-attachment" key={attachment.id} title={attachment.name}>
                <img src={attachment.previewUrl} alt="" width={attachment.width} height={attachment.height} loading="lazy" decoding="async" />
                <span>{attachment.name}</span>
                <button type="button" onClick={() => onRemoveDraftAttachment(attachment.id)} title="移除图片">
                  <Icon name="x" />
                </button>
              </div>
            ))}
          </div>
        )}

        {composerNotice && (
          <Notice
            tone={composerNotice.tone === 'error' ? 'bad' : composerNotice.tone === 'blocked' ? 'warn' : 'info'}
            className={`composer-notice is-${composerNotice.tone}`}
            role={composerNotice.tone === 'error' ? 'alert' : 'status'}
            title={composerNotice.text}
            action={composerNotice.action && (
              <Button size="sm" onClick={composerNotice.action.onClick} disabled={composerNotice.action.disabled}>
                {composerNotice.action.label}
              </Button>
            )}
          >
            {composerNotice.text}
          </Notice>
        )}
        {editingHint !== null && (
          <div className="composer-edit-hint" role="status">
            <Icon name="edit" />
            <span>{editingHint}</span>
            <button type="button" className="composer-edit-cancel" onClick={() => onCancelQueuedPromptEdit?.()}>
              {QUEUE_COPY.cancelEdit}
            </button>
          </div>
        )}
        <div className={workspaceSetupActive ? 'composer-input-field is-worktree-waiting' : 'composer-input-field'}>
          <textarea
            ref={textareaRef}
            rows={1}
            className="input"
            aria-label="描述任务"
            aria-describedby={composerStatus ? 'composer-status' : undefined}
            placeholder={workspaceSetupActive ? undefined : '描述任务，输入 / 调用命令，或粘贴图片…'}
            value={input}
            disabled={workspaceSetupActive}
          onChange={(event) => {
            resetPromptHistory()
            onInput(event.target.value)
          }}
          onCompositionStart={() => {
            compositionActiveRef.current = true
          }}
          onCompositionEnd={() => {
            compositionActiveRef.current = false
            compositionEndedAtRef.current = performance.now()
          }}
          onKeyUp={() => {
            compositionEndedAtRef.current = Number.NEGATIVE_INFINITY
          }}
          onPaste={(event) => {
            const files = imageFilesFromClipboardData(event.clipboardData)
            if (files.length > 0) {
              event.preventDefault()
              onPasteImages(files)
              return
            }
            if (!Array.from(event.clipboardData.types).includes('text/plain')) {
              event.preventDefault()
              onPasteClipboardImage()
            }
          }}
          onKeyDown={(event) => {
            const nativeCompositionActive = event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229 || compositionActiveRef.current
            const imeEnter = event.key === 'Enter' && composerEnterConfirmsIme({
              nativeIsComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
              compositionActive: compositionActiveRef.current,
              compositionEndedAt: compositionEndedAtRef.current,
              now: performance.now()
            })
            if (slashOpen) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                onSlashSel((index) => Math.min(index + 1, slashMatches.length - 1))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                onSlashSel((index) => Math.max(index - 1, 0))
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                onHideSlash()
                return
              }
              if (
                (event.key === 'Enter' || event.key === 'Tab') &&
                !event.shiftKey &&
                !nativeCompositionActive &&
                !imeEnter &&
                slashMatches[slashSel]
              ) {
                event.preventDefault()
                onPickSlash(slashMatches[slashSel])
                return
              }
            }
            if (
              (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
              !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              !nativeCompositionActive
            ) {
              const history = historyNavigation?.history ?? promptHistory
              const navigation = navigateComposerHistory(
                history,
                input,
                historyNavigation?.position ?? null,
                event.key === 'ArrowUp' ? 'older' : 'newer'
              )
              if (navigation) {
                event.preventDefault()
                promptHistoryRef.current = navigation.position == null ? null
                  : { scopeKey: composerScopeKey, history, position: navigation.position }
                onInput(navigation.value)
                requestAnimationFrame(() => {
                  textareaRef.current?.setSelectionRange(navigation.value.length, navigation.value.length)
                })
                return
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (imeEnter || event.repeat) return
              if (sessionLoading || sendBlockedReason) return
              resetPromptHistory()
              onSend()
              return
            }
            if (event.key === 'Escape' && editingQueuedIndex >= 0) {
              event.preventDefault()
              onCancelQueuedPromptEdit?.()
            }
          }}
        />
          {workspaceSetupActive && (
            <span className="composer-waiting-placeholder" aria-hidden="true">
              {workspaceCopy.waitingForWorktreeSetup}
            </span>
          )}
        </div>
        {composerStatus && (
          <div
            id="composer-status"
            className={`composer-status ${composerError ? 'is-error' : 'is-blocked'}`}
            role={composerError ? 'alert' : 'status'}
          >
            <Icon name={composerError ? 'alert' : 'info'} />
            <span>{composerStatus}</span>
            {detectionIssue && onRetryDetection && (
              <button type="button" className="composer-retry-detection" onClick={onRetryDetection} disabled={detectionRetrying}>
                <Icon name="refresh" />{detectionRetrying ? '检测中…' : '重新检测'}
              </button>
            )}
          </div>
        )}
  </>
}
