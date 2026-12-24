import { isCommandId, isSupportedImageMimeType, type AgentInputAttachment } from '@shared/runtime'
import type { ConversationItemRef } from '@shared/conversation'
import { readWorkspaceDraft, type WorkspaceDraftSelection } from './workspace-drafts'

function pastedImageName(file: File, index: number): string {
  if (file.name) return file.name
  const ext = file.type === 'image/jpeg' ? 'jpg' : file.type === 'image/gif' ? 'gif' : file.type === 'image/webp' ? 'webp' : 'png'
  return `pasted-image-${Date.now().toString(36)}-${index + 1}.${ext}`
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(i, i + chunkSize))
  }
  return btoa(binary)
}

export interface ComposerDraftAttachment extends AgentInputAttachment {
  id: string
  previewUrl: string
}

export async function fileToDraftAttachment(file: File, index = 0): Promise<ComposerDraftAttachment | null> {
  if (!isSupportedImageMimeType(file.type)) return null
  const bytes = new Uint8Array(await file.arrayBuffer())
  // 粘贴时就把像素尺寸记在附件上：消息里的图片按同样大小预留位置，解码完成时不会再顶开
  // 后面的文字。量不出来（解码失败）就不写，不留猜测的值。
  const measured = await imagePixelSize(file)
  return {
    id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${index}`,
    kind: 'image',
    name: pastedImageName(file, index),
    mimeType: file.type,
    dataBase64: bytesToBase64(bytes),
    size: file.size,
    ...(measured ?? {}),
    previewUrl: URL.createObjectURL(file)
  }
}

async function imagePixelSize(file: File): Promise<{ width: number, height: number } | null> {
  if (typeof createImageBitmap !== 'function') return null
  try {
    const bitmap = await createImageBitmap(file)
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size.width > 0 && size.height > 0 ? size : null
  } catch {
    return null
  }
}

export function clipboardAttachmentToDraft(attachment: AgentInputAttachment): ComposerDraftAttachment {
  return {
    ...attachment,
    id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}`,
    previewUrl: `data:${attachment.mimeType};base64,${attachment.dataBase64}`
  }
}

export function inputAttachments(attachments: ComposerDraftAttachment[]): AgentInputAttachment[] {
  return attachments.map(({ previewUrl: _previewUrl, id: _id, ...attachment }) => ({ ...attachment }))
}

export function attachmentsAfterSuccessfulSubmit(current: ComposerDraftAttachment[], submittedIds: ReadonlySet<string>): ComposerDraftAttachment[] {
  return current.filter(attachment => !submittedIds.has(attachment.id))
}

export interface ComposerPendingSubmission {
  commandId: string
  conversationId: string
  prompt: string
  attachments: ComposerDraftAttachment[]
  target: { providerId: string; agentProfileId?: string
    model?: { id: string; providerId?: string }; effort?: string; permissionMode: string }
  selectedItems: ConversationItemRef[]
  expectedRevision: number
  expectedContinuationKey: string
  phase: 'unknown' | 'dispatched'
  notSent?: { reason: string }
  submittedAt: number
}

export interface ComposerUnknownReceipt {
  commandId: string
  conversationId: string
  prompt: string
  attachments: ComposerDraftAttachment[]
  reason: string
  submittedAt: number
}

export interface ComposerDraft {
  workspace?: WorkspaceDraftSelection
  input: string
  attachments: ComposerDraftAttachment[]
  pending?: ComposerPendingSubmission
  receipts?: ComposerUnknownReceipt[]
}

interface StoredPending {
  commandId: string
  conversationId: string
  prompt: string
  attachments: AgentInputAttachment[]
  target: ComposerPendingSubmission['target']
  selectedItems: ConversationItemRef[]
  expectedRevision: number
  expectedContinuationKey: string
  phase: ComposerPendingSubmission['phase']
  notSent?: ComposerPendingSubmission['notSent']
  submittedAt: number
}

interface StoredUnknownReceipt {
  commandId: string
  conversationId: string
  prompt: string
  attachments: AgentInputAttachment[]
  reason: string
  submittedAt: number
}

interface StoredDraft {
  workspace?: WorkspaceDraftSelection
  input: string
  attachments: AgentInputAttachment[]
  pending?: StoredPending
  receipts?: StoredUnknownReceipt[]
}

const STORAGE_KEY = 'scry.composer-drafts.v1'
export const MAX_DRAFTS = 32
export const MAX_PENDING_DRAFTS = 8
export const MAX_UNKNOWN_RECEIPTS = 8
export const MAX_UNRESOLVED_SUBMISSIONS = MAX_PENDING_DRAFTS

export function unresolvedSubmissionCount(drafts: ReadonlyMap<string, ComposerDraft>): number {
  let count = 0
  for (const draft of drafts.values()) {
    if (draft.pending) count += 1
    count += draft.receipts?.length ?? 0
  }
  return count
}

function unresolvedSubmissionIds(drafts: ReadonlyMap<string, ComposerDraft>): Set<string> {
  const ids = new Set<string>()
  for (const draft of drafts.values()) {
    if (draft.pending) ids.add(draft.pending.commandId)
    for (const receipt of draft.receipts ?? []) ids.add(receipt.commandId)
  }
  return ids
}

export function hasUnresolvedSubmissionCapacity(drafts: ReadonlyMap<string, ComposerDraft>): boolean {
  return unresolvedSubmissionCount(drafts) < MAX_UNRESOLVED_SUBMISSIONS
}

export const NOT_SENT_REASON_LIMIT = 2000

export function createComposerDraftStore(initial: ReadonlyMap<string, ComposerDraft>) {
  let drafts = initial
  let flush: (() => boolean) | undefined
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => drafts,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update: (update: (current: ReadonlyMap<string, ComposerDraft>) => ReadonlyMap<string, ComposerDraft>) => {
      const previous = drafts
      const next = update(previous)
      if (next === previous) {
        for (const draft of unreferencedReplacedDrafts(previous, next)) releaseDraftPreviews(draft, next)
        return
      }
      drafts = next
      for (const draft of unreferencedReplacedDrafts(previous, next)) releaseDraftPreviews(draft, next)
      for (const listener of listeners) listener()
    },
    flushDrafts: (): boolean | undefined => flush?.(),
    attachPersistence: (next: (() => boolean) | undefined) => { flush = next }
  }
}

export type ComposerDraftStore = ReturnType<typeof createComposerDraftStore>
export const COMPOSER_DRAFT_SAVE_INTERVAL_MS = 250

export function persistComposerDraftStore(
  store: ComposerDraftStore,
  save: (drafts: ReadonlyMap<string, ComposerDraft>) => boolean | void
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  const flush = (): boolean => {
    clearTimeout(timer)
    timer = undefined
    if (!dirty) return true
    dirty = false
    if (save(store.getSnapshot()) === false) {
      dirty = true
      return false
    }
    return true
  }
  const schedule = (): void => {
    dirty = true
    timer ??= setTimeout(flush, COMPOSER_DRAFT_SAVE_INTERVAL_MS)
  }
  const unsubscribe = store.subscribe(schedule)
  schedule()
  store.attachPersistence(flush)
  return {
    flush,
    dispose: () => {
      unsubscribe()
      flush()
      store.attachPersistence(undefined)
    }
  }
}

function validAttachment(value: unknown): value is AgentInputAttachment {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<AgentInputAttachment>
  return item.kind === 'image' &&
    typeof item.name === 'string' && item.name.length > 0 && item.name.length <= 512 &&
    typeof item.mimeType === 'string' && isSupportedImageMimeType(item.mimeType) &&
    typeof item.dataBase64 === 'string' &&
    (item.size === undefined || (Number.isSafeInteger(item.size) && item.size >= 0))
}

function validItemRef(value: unknown): value is ConversationItemRef {
  if (!value || typeof value !== 'object') return false
  const ref = value as Partial<ConversationItemRef>
  return typeof ref.runId === 'string' && ref.runId.length > 0 && ref.runId.length <= 512 &&
    typeof ref.itemId === 'string' && ref.itemId.length > 0 && ref.itemId.length <= 512 &&
    typeof ref.contentHash === 'string' && ref.contentHash.length > 0 && ref.contentHash.length <= 512
}

function validPendingTarget(value: unknown): value is ComposerPendingSubmission['target'] {
  if (!value || typeof value !== 'object') return false
  const target = value as Partial<ComposerPendingSubmission['target']>
  const model = target.model as { id?: unknown; providerId?: unknown } | undefined
  return typeof target.providerId === 'string' && target.providerId.length > 0 &&
    (target.agentProfileId === undefined || (typeof target.agentProfileId === 'string' && target.agentProfileId.length <= 512)) &&
    (target.effort === undefined || (typeof target.effort === 'string' && target.effort.length <= 240)) &&
    typeof target.permissionMode === 'string' && target.permissionMode.length > 0 && target.permissionMode.length <= 64 &&
    (model === undefined || (typeof model?.id === 'string' && model.id.length > 0 && model.id.length <= 240 &&
      (model.providerId === undefined || (typeof model.providerId === 'string' && model.providerId.length <= 240))))
}

function validPending(value: unknown): value is StoredPending {
  if (!value || typeof value !== 'object') return false
  const pending = value as Partial<StoredPending>
  return typeof pending.commandId === 'string' && isCommandId(pending.commandId) &&
    typeof pending.conversationId === 'string' && pending.conversationId.length > 0 &&
    typeof pending.prompt === 'string' &&
    Array.isArray(pending.attachments) && pending.attachments.every(validAttachment) &&
    validPendingTarget(pending.target) &&
    Array.isArray(pending.selectedItems) && pending.selectedItems.every(validItemRef) &&
    Number.isSafeInteger(pending.expectedRevision) && Number(pending.expectedRevision) >= 0 &&
    typeof pending.expectedContinuationKey === 'string' && pending.expectedContinuationKey.length > 0 &&
    (pending.phase === 'dispatched' || pending.phase === 'unknown') &&
    (pending.notSent === undefined ||
      (typeof pending.notSent === 'object' && pending.notSent !== null &&
        typeof (pending.notSent as { reason?: unknown }).reason === 'string' &&
        (pending.notSent as { reason: string }).reason.length <= NOT_SENT_REASON_LIMIT)) &&
    Number.isSafeInteger(pending.submittedAt) && Number(pending.submittedAt) > 0
}

function validUnknownReceipt(value: unknown): value is StoredUnknownReceipt {
  if (!value || typeof value !== 'object') return false
  const receipt = value as Partial<StoredUnknownReceipt>
  return typeof receipt.commandId === 'string' && isCommandId(receipt.commandId) &&
    typeof receipt.conversationId === 'string' && receipt.conversationId.length > 0 &&
    typeof receipt.prompt === 'string' &&
    Array.isArray(receipt.attachments) && receipt.attachments.every(validAttachment) &&
    typeof receipt.reason === 'string' && receipt.reason.length <= NOT_SENT_REASON_LIMIT &&
    Number.isSafeInteger(receipt.submittedAt) && Number(receipt.submittedAt) > 0
}

function unknownReceipt(value: StoredUnknownReceipt): ComposerUnknownReceipt {
  return {
    commandId: value.commandId,
    conversationId: value.conversationId,
    prompt: value.prompt,
    attachments: value.attachments.map(draftAttachment),
    reason: value.reason,
    submittedAt: value.submittedAt
  }
}

function storedUnknownReceipt(receipt: ComposerUnknownReceipt): StoredUnknownReceipt {
  return {
    commandId: receipt.commandId,
    conversationId: receipt.conversationId,
    prompt: receipt.prompt,
    attachments: receipt.attachments.map(({ id: _id, previewUrl: _previewUrl, ...attachment }) => attachment),
    reason: receipt.reason.slice(0, NOT_SENT_REASON_LIMIT),
    submittedAt: receipt.submittedAt
  }
}

function pendingSubmission(value: StoredPending): ComposerPendingSubmission {
  return {
    commandId: value.commandId,
    conversationId: value.conversationId,
    prompt: value.prompt,
    attachments: value.attachments.map(draftAttachment),
    target: { ...value.target, ...(value.target.model ? { model: { ...value.target.model } } : {}) },
    selectedItems: value.selectedItems.map(item => ({ ...item })),
    expectedRevision: value.expectedRevision,
    expectedContinuationKey: value.expectedContinuationKey,
    phase: value.phase,
    ...(value.notSent ? { notSent: { ...value.notSent } } : {}),
    submittedAt: value.submittedAt
  }
}

function storedPending(pending: ComposerPendingSubmission): StoredPending {
  return {
    commandId: pending.commandId,
    conversationId: pending.conversationId,
    prompt: pending.prompt,
    attachments: pending.attachments.map(({ id: _id, previewUrl: _previewUrl, ...attachment }) => attachment),
    target: { ...pending.target, ...(pending.target.model ? { model: { ...pending.target.model } } : {}) },
    selectedItems: pending.selectedItems.map(item => ({ ...item })),
    expectedRevision: pending.expectedRevision,
    expectedContinuationKey: pending.expectedContinuationKey,
    phase: pending.phase,
    ...(pending.notSent ? { notSent: { reason: pending.notSent.reason.slice(0, NOT_SENT_REASON_LIMIT) } } : {}),
    submittedAt: pending.submittedAt
  }
}

function draftAttachment(attachment: AgentInputAttachment, index: number): ComposerDraftAttachment {
  return {
    ...attachment,
    id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${index}`,
    previewUrl: `data:${attachment.mimeType};base64,${attachment.dataBase64}`
  }
}

export function composerDraftKey(context: {
  providerId: string
  agentProfileId?: string
  cwd?: string | null
  sessionId?: string | null
}): string {
  return JSON.stringify([
    context.providerId,
    context.agentProfileId ?? '',
    context.cwd ?? '',
    context.sessionId ?? 'new'
  ])
}

export function readComposerDrafts(storage: Pick<Storage, 'getItem'>): ReadonlyMap<string, ComposerDraft> {
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return new Map()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return new Map()
    const drafts = new Map<string, ComposerDraft>()
    const rows = parsed.filter((row): row is [string, StoredDraft] =>
      Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && Boolean(row[1]) && typeof row[1] === 'object')
    const pendingRows = rows.filter(([, value]) => value && typeof value === 'object' && validPending(value.pending))
    const retainedPending = new Set(pendingRows.slice(-MAX_PENDING_DRAFTS))
    const remainingUnresolved = Math.max(MAX_UNRESOLVED_SUBMISSIONS - retainedPending.size, 0)
    const receiptRows = rows.filter(([, value]) => value && typeof value === 'object' &&
      Array.isArray(value.receipts) && value.receipts.some(validUnknownReceipt))
    const retainedReceipts = new Set(remainingUnresolved > 0 ? receiptRows.slice(-remainingUnresolved) : [])
    const protectedRows = new Set([...retainedPending, ...retainedReceipts])
    const pendingSet = new Set(pendingRows)
    const receiptSet = new Set(receiptRows)
    const remaining = Math.max(MAX_DRAFTS - protectedRows.size, 0)
    const ordinaryRows = rows.filter((row) => !pendingSet.has(row) && !receiptSet.has(row))
    const retained = new Set([...protectedRows, ...ordinaryRows.slice(-remaining)])
    for (const row of rows) {
      if (!retained.has(row)) continue
      const value = row[1]
      if (typeof value.input !== 'string' || !Array.isArray(value.attachments)) continue
      const attachments = value.attachments.filter(validAttachment).map(draftAttachment)
      const workspace = readWorkspaceDraft(value.workspace)
      const pending = validPending(value.pending) ? pendingSubmission(value.pending) : undefined
      const receipts = Array.isArray(value.receipts)
        ? value.receipts.filter(validUnknownReceipt).slice(-MAX_UNKNOWN_RECEIPTS).map(unknownReceipt)
        : []
      if (!value.input && attachments.length === 0 && !workspace && !pending && receipts.length === 0) continue
      drafts.set(row[0], {
        input: value.input, attachments, ...(workspace ? { workspace } : {}),
        ...(pending ? { pending } : {}), ...(receipts.length ? { receipts } : {})
      })
    }
    return trimUnknownReceipts(drafts)
  } catch {
    return new Map()
  }
}

export function writeComposerDrafts(
  storage: Pick<Storage, 'setItem' | 'removeItem'>,
  drafts: ReadonlyMap<string, ComposerDraft>
): boolean {
  try {
    const bounded = trimUnknownReceipts(drafts)
    const entries = [...bounded.entries()].filter(([, draft]) =>
      draft.input.length > 0 || draft.attachments.length > 0 || Boolean(draft.workspace) ||
      Boolean(draft.pending) || (draft.receipts?.length ?? 0) > 0)
    const rows: Array<[string, StoredDraft]> = entries.map(([key, draft]) => [key, {
      ...(draft.workspace ? { workspace: draft.workspace } : {}),
      input: draft.input,
      attachments: draft.attachments.map(({ id: _id, previewUrl: _previewUrl, ...attachment }) => attachment),
      ...(draft.pending ? { pending: storedPending(draft.pending) } : {}),
      ...(draft.receipts?.length ? { receipts: draft.receipts.map(storedUnknownReceipt) } : {})
    }])
    if (rows.length === 0) storage.removeItem(STORAGE_KEY)
    else storage.setItem(STORAGE_KEY, JSON.stringify(rows))
    return true
  } catch {
    return false
  }
}

function previewUrlsOf(draft: ComposerDraft): string[] {
  return [
    ...draft.attachments,
    ...(draft.pending?.attachments ?? []),
    ...(draft.receipts ?? []).flatMap(receipt => receipt.attachments)
  ].map(attachment => attachment.previewUrl).filter(url => url.startsWith('blob:'))
}

function referencedPreviewUrls(drafts: ReadonlyMap<string, ComposerDraft>): Set<string> {
  const referenced = new Set<string>()
  for (const draft of drafts.values()) for (const url of previewUrlsOf(draft)) referenced.add(url)
  return referenced
}

function unreferencedReplacedDrafts(
  previous: ReadonlyMap<string, ComposerDraft>,
  next: ReadonlyMap<string, ComposerDraft>
): ComposerDraft[] {
  const replaced: ComposerDraft[] = []
  for (const [key, draft] of previous) {
    if (next.get(key) === draft) continue
    replaced.push(draft)
  }
  return replaced
}

function releaseDraftPreviews(draft: ComposerDraft, live: ReadonlyMap<string, ComposerDraft>): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  const referenced = referencedPreviewUrls(live)
  for (const url of previewUrlsOf(draft)) {
    if (!referenced.has(url)) URL.revokeObjectURL(url)
  }
}

function trimUnknownReceipts(drafts: ReadonlyMap<string, ComposerDraft>): ReadonlyMap<string, ComposerDraft> {
  let total = 0
  let pendingCount = 0
  for (const draft of drafts.values()) {
    if (draft.pending) pendingCount += 1
    total += draft.receipts?.length ?? 0
  }
  const receiptBudget = Math.min(MAX_UNKNOWN_RECEIPTS, Math.max(MAX_UNRESOLVED_SUBMISSIONS - pendingCount, 0))
  if (total <= receiptBudget) return drafts
  const items: Array<{ key: string; receipt: ComposerUnknownReceipt; order: number }> = []
  let order = 0
  for (const [key, draft] of drafts) {
    for (const receipt of draft.receipts ?? []) items.push({ key, receipt, order: order++ })
  }
  const ordered = [...items].sort((a, b) => a.receipt.submittedAt - b.receipt.submittedAt || a.order - b.order)
  const kept = receiptBudget > 0 ? ordered.slice(-receiptBudget) : []
  const keep = new Set(kept.map(item => item.receipt))
  const next = new Map(drafts)
  for (const [key, draft] of drafts) {
    if (!draft.receipts?.length) continue
    const receipts = draft.receipts.filter(receipt => keep.has(receipt))
    if (receipts.length === draft.receipts.length) continue
    const { receipts: _receipts, ...rest } = draft
    if (receipts.length) next.set(key, { ...rest, receipts })
    else if (rest.input || rest.attachments.length > 0 || rest.pending || rest.workspace) next.set(key, rest)
    else next.delete(key)
  }
  return next
}

export function updateComposerDraft(
  drafts: ReadonlyMap<string, ComposerDraft>,
  key: string,
  update: (current: ComposerDraft) => ComposerDraft
): { drafts: ReadonlyMap<string, ComposerDraft>; evicted: ComposerDraft[]; refused?: 'pending-capacity' } {
  const current = drafts.get(key) ?? { input: '', attachments: [] }
  const nextDraft = update(current)
  const beforeUnresolved = unresolvedSubmissionCount(drafts)
  const beforeIds = unresolvedSubmissionIds(drafts)
  const raw = new Map(drafts)
  raw.delete(key)
  if (nextDraft.input || nextDraft.attachments.length > 0 || nextDraft.pending || (nextDraft.receipts?.length ?? 0) > 0) {
    raw.set(key, nextDraft)
  }
  const afterUnresolved = unresolvedSubmissionCount(raw)
  const addedUnresolved = [...unresolvedSubmissionIds(raw)].some(id => !beforeIds.has(id))
  if (afterUnresolved > MAX_UNRESOLVED_SUBMISSIONS && (addedUnresolved || afterUnresolved > beforeUnresolved)) {
    return { drafts, evicted: [], refused: 'pending-capacity' }
  }
  const next = new Map(trimUnknownReceipts(raw))
  const evicted: ComposerDraft[] = []
  for (const candidate of [...next.keys()]) {
    if (next.size <= MAX_DRAFTS) break
    const existing = next.get(candidate)
    if (candidate === key || existing?.pending || (existing?.receipts?.length ?? 0) > 0) continue
    if (!existing) continue
    evicted.push(existing)
    next.delete(candidate)
  }
  return { drafts: next, evicted }
}
