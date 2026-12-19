import { COMPOSER_BLOCKED_COPY, RUN_STOP_COPY } from '../../constants/copy'
import { COMPOSER_ATTENTION_COPY } from '../../constants/composer-attention-copy'
import type { runStopStatus } from '../../run-stop-status'
import type { backgroundWorkStatus } from '../../background-work-status'

export type ComposerAttentionTone = 'bad' | 'warn' | 'info'
export type ComposerAttentionPriority = 1 | 2 | 3 | 4

export interface ComposerAttentionAction {
  label: string
  onClick: () => void
  disabled?: boolean
  primary?: boolean
  className?: string
  ariaLabel?: string
  dataAttributes?: Record<string, string | undefined>
}

export interface ComposerAttentionItem {
  key: string
  tone: ComposerAttentionTone
  priority: ComposerAttentionPriority
  /** High-risk items stay directly visible even when multiple notices coexist. */
  highRisk?: boolean
  role: 'alert' | 'status'
  title: string
  detail?: string
  detailNote?: string
  className?: string
  dataAttributes?: Record<string, string | undefined>
  action?: ComposerAttentionAction
  secondaryActions?: readonly ComposerAttentionAction[]
  /** Keep detail disclosure expanded initially when recovery choices must be immediately reachable. */
  defaultExpanded?: boolean
  /** When true, this item represents the composer status referenced by aria-describedby. */
  describesComposer?: boolean
}

export interface ComposerNoticeInput {
  text: string
  tone: 'blocked' | 'error' | 'info'
  action?: { label: string; onClick: () => void; disabled?: boolean }
}

export interface BuildComposerAttentionInput {
  composerNotice?: ComposerNoticeInput | null
  composerError?: string | null
  detectionIssue?: string | null
  detectionRetrying?: boolean
  onRetryDetection?: () => void
  sendBlockedReason?: string | null
  showSendBlockedReason?: boolean
  hasDraft: boolean
  busy?: boolean
  workspaceSetupActive?: boolean
  stopStatus?: ReturnType<typeof runStopStatus>
  backgroundStatus?: ReturnType<typeof backgroundWorkStatus>
  pendingQuestionCount?: number
  onStop?: () => void
  extraItems?: readonly ComposerAttentionItem[]
}

function normalizeMessage(text: string): string {
  return text.trim().replace(/[。！!.,，\s]+$/u, '')
}

export function buildComposerAttentionItems(input: BuildComposerAttentionInput): ComposerAttentionItem[] {
  const {
    composerNotice = null,
    composerError = null,
    detectionIssue = null,
    detectionRetrying = false,
    onRetryDetection,
    sendBlockedReason = null,
    showSendBlockedReason = false,
    hasDraft,
    busy = false,
    workspaceSetupActive = false,
    stopStatus,
    backgroundStatus,
    pendingQuestionCount = 0,
    onStop,
    extraItems = []
  } = input

  const items: ComposerAttentionItem[] = []
  const seenTexts = new Set<string>()
  const pushUnique = (item: ComposerAttentionItem): void => {
    const fingerprint = normalizeMessage(item.detail ? `${item.title} ${item.detail}` : item.title)
    if (seenTexts.has(fingerprint)) return
    seenTexts.add(fingerprint)
    items.push(item)
  }

  for (const extra of extraItems) {
    pushUnique(extra)
  }

  if (busy && !workspaceSetupActive && stopStatus && (stopStatus.tone === 'stopping' || stopStatus.tone === 'unsettled')) {
    const isUnsettled = stopStatus.tone === 'unsettled'
    pushUnique({
      key: `run-stop:${stopStatus.tone}`,
      tone: isUnsettled ? 'bad' : 'warn',
      priority: 1,
      highRisk: true,
      role: isUnsettled ? 'alert' : 'status',
      title: stopStatus.label,
      detail: stopStatus.hint,
      className: 'run-status',
      dataAttributes: { 'data-stop-tone': stopStatus.tone },
      action: onStop
        ? {
            label: COMPOSER_ATTENTION_COPY.stopRun,
            onClick: onStop,
            disabled: stopStatus.providerSettled,
            className: 'stop run-status-stop',
            dataAttributes: { 'aria-busy': stopStatus.label === RUN_STOP_COPY.requesting.label ? 'true' : undefined }
          }
        : undefined
    })
  } else if (busy && !workspaceSetupActive && pendingQuestionCount > 0 && backgroundStatus) {
    pushUnique({
      key: 'run-pending-questions',
      tone: 'warn',
      priority: 2,
      highRisk: true,
      role: 'status',
      title: backgroundStatus.label,
      detail: backgroundStatus.hint,
      className: 'run-status',
      dataAttributes: {
        'data-stop-tone': stopStatus?.tone ?? 'running',
        'data-background-waiting': backgroundStatus.waiting ? 'true' : undefined
      },
      action: onStop
        ? {
            label: COMPOSER_ATTENTION_COPY.stopRun,
            onClick: onStop,
            disabled: stopStatus?.providerSettled,
            className: 'stop run-status-stop'
          }
        : undefined
    })
  }

  if (composerError) {
    pushUnique({
      key: 'composer-error',
      tone: 'bad',
      priority: 2,
      highRisk: true,
      role: 'alert',
      title: composerError,
      className: 'composer-status is-error',
      describesComposer: true
    })
  }

  const effectiveDetectionIssue = detectionIssue && detectionIssue !== COMPOSER_BLOCKED_COPY.scanning
    ? detectionIssue
    : null
  if (effectiveDetectionIssue) {
    pushUnique({
      key: 'detection-issue',
      tone: 'warn',
      priority: 2,
      highRisk: true,
      role: 'status',
      title: effectiveDetectionIssue,
      className: 'composer-status is-blocked',
      describesComposer: !composerError,
      action: onRetryDetection
        ? {
            label: detectionRetrying ? COMPOSER_ATTENTION_COPY.retryingDetection : COMPOSER_ATTENTION_COPY.retryDetection,
            onClick: onRetryDetection,
            disabled: detectionRetrying,
            className: 'composer-retry-detection'
          }
        : undefined
    })
  }

  if (composerNotice) {
    const tone: ComposerAttentionTone =
      composerNotice.tone === 'error' ? 'bad' : composerNotice.tone === 'blocked' ? 'warn' : 'info'
    pushUnique({
      key: `composer-notice:${composerNotice.tone}`,
      tone,
      priority: tone === 'bad' ? 2 : tone === 'warn' ? 2 : 3,
      highRisk: tone !== 'info',
      role: tone === 'bad' ? 'alert' : 'status',
      title: composerNotice.text,
      className: `composer-notice is-${composerNotice.tone}`,
      action: composerNotice.action
        ? {
            label: composerNotice.action.label,
            onClick: composerNotice.action.onClick,
            disabled: composerNotice.action.disabled
          }
        : undefined
    })
  }

  const visibleSendBlocked = sendBlockedReason &&
    sendBlockedReason !== COMPOSER_BLOCKED_COPY.scanning &&
    (showSendBlockedReason || hasDraft)
    ? sendBlockedReason
    : null
  if (visibleSendBlocked) {
    pushUnique({
      key: 'send-blocked',
      tone: 'warn',
      priority: 2,
      highRisk: true,
      role: 'status',
      title: visibleSendBlocked,
      className: 'composer-status is-blocked',
      describesComposer: !composerError && !effectiveDetectionIssue
    })
  }

  return items.sort((a, b) => a.priority - b.priority)
}
