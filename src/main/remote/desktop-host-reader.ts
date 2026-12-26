import { recordRunStage, runStageTimingEnabled } from '../run-stage-timing'
import type { AgentInputAttachment } from '../../shared/runtime'
import { readStoredAttachmentBytes } from '../attachment-store'
import { DESKTOP_ATTACHMENT_MAX_BYTES, DESKTOP_ATTACHMENT_MAX_COUNT } from './desktop-attachments'
import { DESKTOP_HISTORY_CHUNK_BYTES, DESKTOP_HISTORY_MAX_BYTES, REMOTE_PROTOCOL_VERSION, type DesktopHostRead, type DesktopHostReadResult, type DesktopRemoteContext, type DesktopTraceCursor } from '../../shared/desktop-remote'
import type { ActiveRun } from '../../shared/trace'
import type { ProviderId } from '../../shared/provider'
import type { ScRead } from '../../shared/source-control'
import type { WorkspaceChoices, WorkspaceChoicesRequest } from '../../shared/workspace-selection'
import { mergeSessionTurns } from '../session-history'
import { historyPageBudget } from '../../shared/session-history'
import { readTraceArchivePageAsync, readTraceArchiveVersionAsync, readTraceArchiveTurnForHistory } from '../transcript-archive'
import { createTraceRevisions } from './desktop-trace-delta'
import { readDesktopArchivedTrace } from './desktop-archived-trace'
import { cacheDesktopBytePage, desktopHistoryChunk, DESKTOP_PAGE_IDLE_MS, sweepDesktopBytePages } from './desktop-byte-pages'

// Leave room for the desktop transport's outer response envelope.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024 - 1024
const PROVIDERS: readonly string[] = ['claude', 'codex', 'qoder', 'opencode', 'pi', 'rotom', 'antigravity']

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_request')
  return value as Record<string, unknown>
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) throw new Error('invalid_request')
  return value
}

export function parseDesktopHostRead(value: unknown): DesktopHostRead {
  const query = object(value)
  if (query.settledTail !== undefined) throw new Error('invalid_request')
  if (query.kind === 'info') return { kind: 'info' }
  if (query.kind === 'workspaceChoices') {
    const request = object(query.request)
    if (request.kind !== 'branches' && request.kind !== 'worktrees') throw new Error('invalid_request')
    let cursor: WorkspaceChoicesRequest['cursor']
    if (request.cursor !== undefined) {
      const value = object(request.cursor)
      const revision = text(value.revision, 24)
      if (!/^[a-f0-9]{24}$/.test(revision) || !Number.isSafeInteger(value.offset) || (value.offset as number) < 0 || (value.offset as number) > 1_000) throw new Error('invalid_request')
      cursor = { revision, offset: value.offset as number }
    }
    const search = request.query === undefined ? undefined : request.query
    if (search !== undefined && (typeof search !== 'string' || search.length > 240 || search.includes('\0'))) throw new Error('invalid_request')
    const selectedWorktreeId = request.selectedWorktreeId === undefined ? undefined : text(request.selectedWorktreeId, 24)
    if (selectedWorktreeId && !/^[a-f0-9]{24}$/.test(selectedWorktreeId)) throw new Error('invalid_request')
    return { kind: 'workspaceChoices', request: {
      cwd: text(request.cwd, 4096), kind: request.kind,
      ...(search === undefined ? {} : { query: search }),
      ...(selectedWorktreeId ? { selectedWorktreeId } : {}),
      ...(cursor ? { cursor } : {})
    } }
  }
  if (query.kind === 'validateWorkspaceBranch') {
    const request = object(query.request)
    const repositoryId = text(request.repositoryId, 64)
    if (!/^[a-f0-9]{64}$/.test(repositoryId)) throw new Error('invalid_request')
    return { kind: 'validateWorkspaceBranch', request: { cwd: text(request.cwd, 4096), repositoryId, name: text(request.name, 240) } }
  }
  if (query.kind !== 'history' && query.kind !== 'trace' && query.kind !== 'image') throw new Error('invalid_request')
  const input = object(query.context)
  const providerId = text(input.providerId, 64)
  if (!PROVIDERS.includes(providerId)) throw new Error('provider_unsupported')
  const context: DesktopRemoteContext = {
    providerId,
    cwd: text(input.cwd, 4096),
    ...(input.agentProfileId === undefined ? {} : { agentProfileId: text(input.agentProfileId, 128) }),
    ...(input.externalSessionId === undefined ? {} : { externalSessionId: text(input.externalSessionId, 256) })
  }
  if (query.images !== undefined && query.images !== true) throw new Error('invalid_request')
  if (query.historyScope !== undefined && (query.historyScope !== 'session' || query.kind === 'trace')) throw new Error('invalid_request')
  if (query.archive !== undefined && (query.archive !== true || query.kind !== 'trace' || !context.externalSessionId ||
      query.delta !== undefined)) throw new Error('invalid_request')
  const scope = query.historyScope === 'session' ? { historyScope: 'session' as const } : {}
  if (query.kind === 'trace') {
    let delta: { after?: DesktopTraceCursor } | undefined
    if (query.delta !== undefined) {
      const value = object(query.delta)
      if (value.after === undefined) delta = {}
      else {
        const after = object(value.after)
        if (!Number.isSafeInteger(after.count) || Number(after.count) < 0) throw new Error('invalid_request')
        delta = { after: { revision: text(after.revision, 128), count: after.count as number } }
      }
    }
    return { kind: 'trace', context, runId: text(query.runId, 128), ...(query.images ? { images: true } : {}), ...(delta ? { delta } : {}), ...parseByteChunks(query),
      ...(query.archive ? { archive: true } : {}) }
  }
  if (query.kind === 'image') {
    if (!Number.isSafeInteger(query.index) || Number(query.index) < 0 || Number(query.index) >= DESKTOP_ATTACHMENT_MAX_COUNT) throw new Error('invalid_request')
    let chunk: { id: string; offset: number } | undefined
    if (query.chunk !== undefined) {
      const value = object(query.chunk)
      if (!Number.isSafeInteger(value.offset) || Number(value.offset) <= 0 || Number(value.offset) >= DESKTOP_ATTACHMENT_MAX_BYTES) throw new Error('invalid_request')
      chunk = { id: text(value.id, 128), offset: value.offset as number }
    }
    return {
      kind: 'image', context, ...scope, runId: text(query.runId, 128), index: query.index as number,
      ...(query.providerTurnId === undefined ? {} : { providerTurnId: text(query.providerTurnId, 256) }),
      ...(chunk ? { chunk } : {})
    }
  }
  if (!context.externalSessionId) throw new Error('session_required')
  if (query.before !== undefined && (!Number.isSafeInteger(query.before) || Number(query.before) < 0)) throw new Error('invalid_request')
  return {
    kind: 'history', context, ...scope,
    ...(query.before === undefined ? {} : { before: query.before as number }),
    ...(query.snapshot === undefined ? {} : { snapshot: text(query.snapshot, 128) }),
    ...(query.images === true ? { images: true } : {}),
    ...parseByteChunks(query)
  }
}

function parseByteChunks(query: Record<string, unknown>): { byteChunks?: true; chunk?: { id: string; offset: number } } {
  if (query.byteChunks !== undefined && query.byteChunks !== true) throw new Error('invalid_request')
  if (query.chunk === undefined) return query.byteChunks === true ? { byteChunks: true } : {}
  const input = object(query.chunk)
  if (query.byteChunks !== true || !Number.isSafeInteger(input.offset) || Number(input.offset) <= 0 || Number(input.offset) >= DESKTOP_HISTORY_MAX_BYTES) throw new Error('invalid_request')
  return { byteChunks: true, chunk: { id: text(input.id, 128), offset: input.offset as number } }
}

// This reader is injected only by the App composition using canonical run
// orchestration. It is not an alternate execution surface or a filesystem proxy.
export function createDesktopHostReader(deps: {
  userDataDir: string
  hostId(): string
  subscribe?: 1
  authorizeWorkspace(cwd: string, scope?: 'local' | 'remote'): string
  authorizeSession?(context: DesktopRemoteContext): void
  getRun(runId: string): ActiveRun | null
  workspaceChoices?: (request: WorkspaceChoicesRequest) => Promise<ScRead<WorkspaceChoices>>
  validateWorkspaceBranch?: (request: { cwd: string; repositoryId: string; name: string }) => Promise<ScRead<{ name: string }>>
}): (query: DesktopHostRead, scope?: 'local' | 'remote') => Promise<DesktopHostReadResult> {
  // Cache only immutable serialized pages, never a full session. Continuations
  // reauthorize the workspace but reuse the original stamped bytes, so archive
  // writes cannot mix snapshots or force repeated projection of a large turn.
  // The shared assembled-page cap also bounds the reader's total cached bytes; up to four
  // smaller pages may coexist. 60s-idle cursors are pruned on access. Expired or evicted
  // cursors fail explicitly, never as empty history.
  const pages = new Map<string, { key: string; bytes: Buffer; touched: number; image?: Pick<AgentInputAttachment, 'name' | 'mimeType'> }>()
  const traceRevisions = createTraceRevisions()
  function cache(key: string, bytes: Buffer, image?: Pick<AgentInputAttachment, 'name' | 'mimeType'>): string {
    return cacheDesktopBytePage(pages, { key, bytes, touched: Date.now(), ...(image ? { image } : {}) })
  }
  return async (query, scope) => {
    const now = Date.now()
    sweepDesktopBytePages(pages, now)
    traceRevisions.sweep(now, DESKTOP_PAGE_IDLE_MS)
    if (query.kind === 'info') return { kind: 'info', protocol: REMOTE_PROTOCOL_VERSION, hostId: deps.hostId(), execution: 'canonical', traceDelta: 1,
      ...(deps.subscribe === 1 ? { subscribe: 1 as const } : {}),
      ...(deps.workspaceChoices && deps.validateWorkspaceBranch ? { managedWorktrees: 1 as const } : {}) }
    if (query.kind === 'workspaceChoices') {
      if (!deps.workspaceChoices) throw new Error('workspace_selection_unavailable')
      return { kind: 'workspaceChoices', value: await deps.workspaceChoices({ ...query.request, cwd: deps.authorizeWorkspace(query.request.cwd) }) }
    }
    if (query.kind === 'validateWorkspaceBranch') {
      if (!deps.validateWorkspaceBranch) throw new Error('workspace_selection_unavailable')
      return { kind: 'validateWorkspaceBranch', value: await deps.validateWorkspaceBranch({ ...query.request, cwd: deps.authorizeWorkspace(query.request.cwd) }) }
    }
    const cwd = deps.authorizeWorkspace(query.context.cwd, scope)
    const context = { ...query.context, cwd }
    const sessionScope = query.kind !== 'trace' && query.historyScope === 'session'
    if (sessionScope) {
      if (!deps.authorizeSession || !context.externalSessionId) throw new Error('history_session_authority_unavailable')
      deps.authorizeSession(context)
    }
    let result: DesktopHostReadResult
    if (query.kind === 'image') {
      const key = JSON.stringify({ kind: 'image', context, sessionScope, runId: query.runId, providerTurnId: query.providerTurnId, index: query.index })
      let id = query.chunk?.id
      const offset = query.chunk?.offset ?? 0
      if (!id) {
        // Display images come from the exact bound archive turn, not whichever
        // runtime happens to retain that run id. Live trace reads stay scoped.
        const run = sessionScope ? null : deps.getRun(query.runId)
        if (run && (run.cwd !== cwd || run.providerId !== context.providerId || (run.agentProfileId ?? '') !== (context.agentProfileId ?? '') || (context.externalSessionId !== undefined && run.externalSessionId !== context.externalSessionId))) throw new Error('run_context_mismatch')
        const archived = !run && context.externalSessionId ? await readTraceArchiveTurnForHistory({
          cwd, sessionId: context.externalSessionId, userDataDir: deps.userDataDir, providerId: context.providerId as ProviderId,
          runId: query.runId, providerTurnId: query.providerTurnId, maxBytes: DESKTOP_HISTORY_MAX_BYTES
        }) : undefined
        if (archived && !sessionScope && archived.turn.agentProfileId !== (context.agentProfileId ?? null)) throw new Error('history_profile_unavailable')
        const attachment = (run?.attachments ?? archived?.turn.attachments)?.[query.index]
        if (!attachment) throw new Error('attachment_unavailable')
        const bytes = await readStoredAttachmentBytes(deps.userDataDir, query.runId, attachment, DESKTOP_ATTACHMENT_MAX_BYTES)
        deps.authorizeWorkspace(cwd, scope)
        id = cache(key, bytes, { name: attachment.name, mimeType: attachment.mimeType })
      }
      const page = pages.get(id)
      if (!page?.image || page.key !== key || offset >= page.bytes.length || offset % DESKTOP_HISTORY_CHUNK_BYTES !== 0) throw new Error('invalid_image_chunk')
      page.touched = Date.now()
      if (offset + DESKTOP_HISTORY_CHUNK_BYTES >= page.bytes.length) pages.delete(id)
      if (sessionScope) deps.authorizeSession!(context)
      return { kind: 'image_chunk', id, offset, totalBytes: page.bytes.length, data: page.bytes.subarray(offset, offset + DESKTOP_HISTORY_CHUNK_BYTES).toString('base64'), ...page.image,
        ...(sessionScope ? { historyScope: 'session' as const } : {}) }
    }
    // Live traces are captured once and continued from the same immutable bytes;
    // later polls start a new snapshot instead of mixing two run states. The
    // delta cursor is part of the key, so a continuation cannot answer another base.
    const chunkKey = query.kind === 'trace'
      ? JSON.stringify({ kind: 'trace', context, runId: query.runId, images: query.images === true, delta: query.delta, archive: query.archive })
      : JSON.stringify({ context, sessionScope, before: query.before, snapshot: query.snapshot })
    if (query.chunk) {
      const page = pages.get(query.chunk.id)
      if (!page || page.image || page.key !== chunkKey || query.chunk.offset >= page.bytes.length || query.chunk.offset % DESKTOP_HISTORY_CHUNK_BYTES !== 0) throw new Error(`invalid_${query.kind}_chunk`)
      page.touched = Date.now()
      pages.delete(query.chunk.id)
      if (query.chunk.offset + DESKTOP_HISTORY_CHUNK_BYTES < page.bytes.length) pages.set(query.chunk.id, page)
      return desktopHistoryChunk(query.chunk.id, page.bytes, query.chunk.offset)
    }
    if (query.kind === 'trace' && query.archive) {
      result = await readDesktopArchivedTrace(deps.userDataDir, cwd, query)
    } else if (query.kind === 'trace') {
      const run = deps.getRun(query.runId)
      if (run && (run.cwd !== cwd || run.providerId !== context.providerId ||
          (run.agentProfileId ?? '') !== (context.agentProfileId ?? '') ||
          (context.externalSessionId !== undefined && run.externalSessionId !== context.externalSessionId))) {
        throw new Error('run_context_mismatch')
      }
      if (!run) traceRevisions.forget(query.runId)
      const images = query.images && run ? { imageCount: run.attachments?.length ?? 0 } : {}
      const shown = query.images && run ? { ...run, attachments: undefined } : run
      // Only an answer that carries the model's own text is the delivery: an empty poll
      // answered before the Provider said anything is not part of the first token's wait.
      if (shown && runStageTimingEnabled() &&
          shown.items.some((item) => typeof item.text === 'string' && item.text.trim().length > 0)) {
        recordRunStage(query.runId, 'traceRead')
      }
      if (!query.delta || !shown) result = { kind: 'trace', run: shown, ...images }
      else {
        const answer = traceRevisions.observe(query.runId, shown.items, query.delta.after, now)
        const { items, ...meta } = shown
        result = answer.reset
          ? { kind: 'trace', run: shown, ...images, revision: answer.revision, reset: true }
          : { kind: 'trace_delta', run: meta, ...images, base: query.delta.after!.revision, revision: answer.revision, count: answer.count,
              changes: answer.changes.map((index) => ({ index, item: items[index] })) }
      }
    } else {
      const args = {
        cwd, providerId: context.providerId as ProviderId,
        ...(!sessionScope ? { agentProfileId: context.agentProfileId ?? null } : {}),
        sessionId: context.externalSessionId!, userDataDir: deps.userDataDir
      }
      const version = await readTraceArchiveVersionAsync(args)
      if (query.snapshot !== undefined && query.snapshot !== version.version) throw new Error('history_snapshot_changed')
      // D6/G7: the device page follows the baseline budget — the newest 10 turns / 1 MiB, an older page
      // 40 turns / 2 MiB. The archive page is read once and then cut by whole turns, never by text.
      const budget = historyPageBudget(query.before !== undefined)
      const page = await readTraceArchivePageAsync(args, {
        ...(sessionScope ? { requireComplete: true } : { agentProfileId: args.agentProfileId }),
        limit: budget.turns,
        ...(query.before === undefined ? {} : { before: query.before })
      })
      const after = await readTraceArchiveVersionAsync(args)
      if (version.version !== after.version) throw new Error('history_snapshot_changed')
      // Do not hydrate host filesystem attachment paths into client-local URLs.
      // Tool bodies remain honestly bounded by the existing history projection.
      let turns = mergeSessionTurns([], page.archive, undefined, { hydrateAttachments: false })
      let offset = page.offset
      let hasOlder = page.hasOlder
      // A page that holds one enormous turn stays one turn: the byte budget drops whole turns, and the
      // cursor moves to the oldest turn the page no longer serves. A discarded turn occupies an archive
      // slot but no served slot, so the cursor follows the archive and not the served count.
      const archiveIndexes = (page.archive?.turns ?? [])
        .map((turn, index) => (turn.discardedAt === undefined ? index : -1))
        .filter((index) => index >= 0)
      let dropped = 0
      while (turns.length > 1 && Buffer.byteLength(JSON.stringify(turns), 'utf8') > budget.bytes) {
        turns = turns.slice(1)
        dropped += 1
        offset = page.offset + (archiveIndexes[dropped - 1] ?? dropped - 1) + 1
        hasOlder = true
      }
      result = {
        kind: 'history', history: {
          ...(sessionScope ? { historyScope: 'session' as const } : {}),
          ...(query.images ? { imageCounts: Object.fromEntries((page.archive?.turns ?? []).filter(turn => turn.attachments?.length).map(turn => [turn.runId, turn.attachments!.length])) } : {}),
          turns, hasOlder, before: offset, snapshot: after.version,
          source: 'trace_archive', status: page.archive ? 'available' : 'unavailable',
          ...(page.archive ? {} : { reason: 'trace_archive_unavailable' })
        }
      }
    }
    // A read may await archive IO while the host removes a workspace grant.
    deps.authorizeWorkspace(cwd, scope)
    if (sessionScope) deps.authorizeSession!(context)
    const serialized = JSON.stringify(result)
    const size = Buffer.byteLength(serialized)
    if (size <= MAX_RESPONSE_BYTES) return result
    if (!query.byteChunks || size > DESKTOP_HISTORY_MAX_BYTES) throw new Error('desktop_evidence_response_too_large')
    const bytes = Buffer.from(serialized)
    const id = cache(chunkKey, bytes)
    return desktopHistoryChunk(id, bytes, 0)
  }
}
