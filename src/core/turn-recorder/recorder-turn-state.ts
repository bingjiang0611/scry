import { createHash } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { ProviderId } from '../../shared/provider.js'
import type { TraceEvent } from '../../shared/trace.js'
import { partial, type TurnEvidence } from '../../shared/turn-record.js'
import { captureToolContent, isFullToolContentPolicy, persistModelEventContent, persistToolEventContent, type ToolContentPolicy } from './tool-content.js'
import { writeRecorderContent } from './content-store.js'
import { markSessionAttention, withSessionAttentionLock } from './attention.js'
import { statTranscript } from './recorder-transcript-fs.js'
import { safeKey } from './store-index.js'
import { discoverRepositories, type RecorderEnablement } from './config.js'
import { beginGitTurnDiff } from './git.js'
import { reasonOf } from './git-command.js'
import type { GitTurnDiffCapture } from './git-capture.js'
import { hostProcessChain, validHostChain } from './host-process.js'
import { continuationCaptures, segmentCaptureDir } from './recorder-segment-diff.js'
import { isOptInExplicitCapture, resolveWorkspaceCaptureRoot } from './session-capture-discovery.js'
import { rememberQoderRequest } from './qoder-stop-evidence.js'
import { readJson, writeJsonAtomic } from './io.js'
import { recorderInboxHasCaptureStop } from './inbox.js'
import { listRecordSummaries, stableHash, updateHealth } from './store.js'
import { publishQuarantinedOpenTurn, recorderOpenPath as openPath, recorderSessionRoot as sessionRoot, recorderStatePath as statePath, recorderTurnRoot as turnRoot, type RecorderOpenTurnState as OpenTurnState, type RecorderSessionState as SessionState } from './runtime-state.js'
import { lifecycleTraceEvents } from './recorder-lifecycle-events.js'
import { stableTranscript } from './recorder-transcript-cache.js'
import { CaptureRequestError, type SessionCaptureContext } from './session-capture-contract.js'

export interface CaptureClaimIdentity {
  startedAt?: string
  userText?: string
  providerTurnId?: string
  baselineAt?: string
  pendingQoderTranscriptPath?: string
}
import { type StoredLifecycleEvent, observedNow, piTranscriptAnchorOf, promptOf, startFingerprintOf, stringAt, subagentScopedPayload, timestampOf, transcriptPathOf, providerTurnIdOf } from './recorder-contracts.js'

/**
 * Byte offset where this turn's own rows begin, read when the turn opens.
 *
 * Older builds wrote `0` here for every turn, which readers could only take as "the file starts
 * here" — for a session transcript that already held gigabytes, that is a claim the recorder never
 * verified. A size read at open is the honest value; a path that cannot be read, or that only
 * appears after the turn already produced rows, is `null` (unknown) so no reader mistakes it for 0.
 */
async function transcriptStartOffsetAt(path: string): Promise<number | null> {
  try {
    return (await statTranscript(path)).size
  } catch {
    return null
  }
}

export async function nextSessionState(dataRoot: string, root: string, provider: ProviderId, sessionId: string): Promise<SessionState> {
  const cached = await readJson<SessionState>(statePath(root))
  if (cached) return cached
  const committed = (await listRecordSummaries(dataRoot)).filter((record) => record.provider === provider && record.sessionId === sessionId)
  const maxGeneration = Math.max(...committed.map((record) => record.generation), 0)
  const maxTurnIndex = Math.max(...committed.map((record) => record.turnIndex), 0)
  return { schemaVersion: 1, lastGeneration: maxGeneration, lastTurnIndex: maxTurnIndex }
}

export { resolveTurnEnd } from './recorder-turn-end.js'

const OPEN_TURN_REPOSITORY_CONCURRENCY = 8

function noBaselineCapture(repository: string): GitTurnDiffCapture {
  return {
    beforeAt: new Date().toISOString(),
    captureMs: 0,
    status: 'unavailable',
    reason: 'no_baseline',
    requestedRoot: repository
  }
}

async function beginRepositoryCapture(
  repository: string,
  captureDir: string,
  excludedPaths: string[]
): Promise<GitTurnDiffCapture> {
  try {
    return await beginGitTurnDiff(repository, 5_000, captureDir, excludedPaths, false, undefined, { skipLocationSample: true })
  } catch (error) {
    const reason = reasonOf(error)
    return {
      ...noBaselineCapture(repository),
      status: reason === 'deadline' ? 'timeout' : 'failed',
      reason
    }
  }
}

export async function beginOpenTurn(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  provider: ProviderId,
  sessionId: string,
  event: string,
  payload: Record<string, unknown>,
  managedByScry = false,
  staleTerminalProtection = false,
  uploadEnvironment?: import('./commit-environment.js').UploadEnvironment,
  capture?: SessionCaptureContext,
  claim?: CaptureClaimIdentity,
  continuation?: import('./runtime-state.js').RecorderContinuation,
  host?: import('./host-process.js').HostProcess[],
  launchClient?: string,
  hostSource?: import('./runtime-state.js').HostChainSource,
  openingEvent?: string
): Promise<OpenTurnState> {
  const root = sessionRoot(enablement.dataRoot, provider, sessionId)
  const session = await nextSessionState(enablement.dataRoot, root, provider, sessionId)
  const generation = session.lastGeneration + 1
  const turnIndex = session.lastTurnIndex + 1
  const prompt = continuation ? undefined : claim?.userText ?? promptOf(payload)
  const promptHash = prompt ? createHash('sha256').update(prompt).digest('hex') : undefined
  const rawManagedRunId = managedByScry ? stringAt(payload, 'scry_managed_run_id') : undefined
  const rawManagedPromptHash = managedByScry ? stringAt(payload, 'scry_managed_prompt_hash') : undefined
  const managedRunId = rawManagedRunId && rawManagedRunId.length <= 256 && !/[\r\n]/.test(rawManagedRunId)
    ? rawManagedRunId
    : undefined
  const managedPromptHash = rawManagedPromptHash && /^[a-f0-9]{64}$/.test(rawManagedPromptHash)
    ? rawManagedPromptHash
    : undefined
  const providerTurnId = claim?.providerTurnId ?? providerTurnIdOf(payload, provider)
  const requestSetId = provider === 'qoder' ? stringAt(payload, 'request_set_id', 'requestSetId') : undefined
  const rawCwd = stringAt(payload, 'cwd')
  const hostCwd = rawCwd && isAbsolute(rawCwd) ? rawCwd : undefined
  const transcriptPath = claim?.pendingQoderTranscriptPath ? undefined : transcriptPathOf(payload)
  const transcriptOffset = transcriptPath ? await transcriptStartOffsetAt(transcriptPath) : null
  const piTranscriptAnchor = provider === 'pi' ? piTranscriptAnchorOf(payload) : undefined
  const open: OpenTurnState = {
    ...(isFullToolContentPolicy(enablement.config.capture) ? { toolContentPolicy: {
      toolOutput: 'full' as const,
      toolContentFieldBytes: enablement.config.capture.toolContentFieldBytes,
      toolContentTurnBytes: enablement.config.capture.toolContentTurnBytes
    } } : {}),
    schemaVersion: 1,
    provider,
    sessionId,
    generation,
    turnIndex,
    status: 'open',
    openingEvent: openingEvent ?? event,
    ...(capture ? { initialization: 'pending' as const } : {}),
    startedAt: claim?.startedAt ?? timestampOf(payload),
    startFingerprint: capture && !(claim && provider === 'qoder' && event === 'UserPromptSubmit')
      ? `capture:${capture.captureId}` : startFingerprintOf(provider, event, payload),
    ...(capture ? {
      capture: {
        protocol: capture.protocol,
        captureId: capture.captureId,
        source: capture.source,
        task: capture.task,
        ...(capture.client ? { client: capture.client } : {}),
        openedAt: capture.openedAt,
        ...(capture.diffExclude?.length ? { diffExclude: capture.diffExclude } : {}),
        ...(claim?.baselineAt ? { baselineAt: claim.baselineAt } : {})
      }
    } : {}),
    ...(enablement.config.capture.prompt && prompt ? { prompt } : {}),
    ...(promptHash ? { promptHash } : {}),
    ...(managedRunId ? { managedRunId } : {}),
    ...(managedPromptHash ? { managedPromptHash } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    transcriptStartOffset: transcriptOffset,
    ...(claim?.pendingQoderTranscriptPath ? { pendingQoderTranscriptPath: claim.pendingQoderTranscriptPath } : {}),
    ...(piTranscriptAnchor ? { piTranscriptAnchor } : {}),
    ...(providerTurnId ? { providerTurnId } : {}),
    ...(requestSetId ? { requestSetId } : {}),
    ...(hostCwd ? { hostCwd } : {}),
    ...(host?.length ? { host } : {}),
    ...(host?.length && hostSource ? { hostSource } : {}),
    ...(managedByScry ? { managedByScry: true } : {}),
    ...(!managedByScry && launchClient ? { launchClient } : {}),
    ...(staleTerminalProtection ? { staleTerminalProtection: true } : {}),
    ...(continuation ? { continuation } : {}),
    uploadEnvironment,
    captures: []
  }
  await withSessionAttentionLock(enablement.dataRoot, provider, safeKey(sessionId), async () => {
    await markSessionAttention(enablement.dataRoot, provider, safeKey(sessionId))
    await writeJsonAtomic(openPath(root), open)
  })
  await writeJsonAtomic(statePath(root), rememberQoderRequest({ ...session, lastGeneration: generation, lastTurnIndex: turnIndex }, open))
  if (!managedByScry && continuation && enablement.config.capture.diff) {
    open.captures = await continuationCaptures({
      frozen: session.lastSegment?.frozenDiffs,
      repositories: session.captureRepositories ?? [],
      captureRoot: segmentCaptureDir(root, generation),
      excludedPaths: [enablement.dataRoot]
    })
  } else if (!managedByScry && !continuation && enablement.config.capture.diff) {
    const captureDir = segmentCaptureDir(root, generation)
    const discovery = await discoverRepositories(enablement.workspaceRoot, enablement.config, false, !!capture)
    open.repositoryDiscovery = {
      maxDepth: discovery.maxDepth,
      depthLimitedDirectories: discovery.depthLimitedDirectories,
      ...(discovery.worktreeDiscovery ? { worktreeDiscovery: discovery.worktreeDiscovery } : {})
    }
    const optInCapture = isOptInExplicitCapture(enablement, !!capture)
    const boundedCandidates = [
      enablement.workspaceRoot,
      ...(hostCwd && hostCwd !== enablement.workspaceRoot ? [hostCwd] : []),
      ...(!optInCapture ? (session.captureRepositories ?? []) : [])
    ]
    const resolvedCandidates = await Promise.all(
      boundedCandidates.map(candidate => resolveWorkspaceCaptureRoot(enablement.workspaceRoot, candidate, true))
    )
    const scopedCandidates = resolvedCandidates.flatMap(item => item.kind === 'inside' ? [item.captureRoot] : [])
    const rawRepositories = [
      ...discovery.repositories,
      ...(optInCapture ? (session.captureRepositories ?? []) : []),
      ...scopedCandidates
    ]
    const unique = new Set<string>()
    const identities = await Promise.all(rawRepositories.map(path => realpath(path).catch(() => path)))
    const repositories = rawRepositories.filter((_, index) => {
      const identity = identities[index]
      if (unique.has(identity)) return false
      unique.add(identity)
      return true
    })
    open.captures = repositories.map(repository => ({
      repository,
      capture: noBaselineCapture(repository)
    }))
    await writeJsonAtomic(openPath(root), open)
    for (let offset = 0; offset < repositories.length; offset += OPEN_TURN_REPOSITORY_CONCURRENCY) {
      if (offset > 0 && capture && await recorderInboxHasCaptureStop(root, capture.captureId, capture.openedAt)) break
      const batch = repositories.slice(offset, offset + OPEN_TURN_REPOSITORY_CONCURRENCY)
      const additions = await Promise.all(batch.map(async (repository) => ({
        repository,
        capture: await beginRepositoryCapture(repository, captureDir, [enablement.dataRoot])
      })))
      const captures = new Map(additions.map(item => [item.repository, item.capture]))
      open.captures = open.captures.map(item => {
        const capture = captures.get(item.repository)
        return capture ? { repository: item.repository, capture } : item
      })
      await writeJsonAtomic(openPath(root), open)
    }
  }
  if (capture) {
    open.initialization = 'complete'
    await writeJsonAtomic(openPath(root), open)
  } else if (!managedByScry && enablement.config.capture.diff) {
    await writeJsonAtomic(openPath(root), open, { sync: false })
  }
  return open
}

export function captureTurnInitializationIssue(
  open: OpenTurnState, enablement: Extract<RecorderEnablement, { enabled: true }>
): string | undefined {
  const legacyIncomplete = open.initialization === undefined && enablement.config.capture.diff
    && !open.managedByScry && !open.repositoryDiscovery
    && (!open.continuation || !open.captures.length)
  if (open.initialization === 'pending' || legacyIncomplete) {
    return 'capture baseline initialization was interrupted; the current turn diff is unavailable'
  }
  return undefined
}

export function assertCaptureTurnInitialized(
  open: OpenTurnState, enablement: Extract<RecorderEnablement, { enabled: true }>
): void {
  const issue = captureTurnInitializationIssue(open, enablement)
  if (issue) throw new CaptureRequestError('recorder_unavailable', `${issue}; refusing to replace its baseline`)
}

export async function beginCaptureTurn(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  provider: ProviderId,
  sessionId: string,
  context: SessionCaptureContext,
  transcriptPath: string,
  payload: Record<string, unknown>,
  ancestryFromPid?: number,
  claimedHostChain?: import('./host-process.js').HostProcess[],
  pendingTranscriptPath?: string,
  synchronousClaim = false
): Promise<OpenTurnState> {
  const root = sessionRoot(enablement.dataRoot, provider, sessionId)
  const open = await readJson<OpenTurnState>(openPath(root))
  if (open) {
    assertCaptureTurnInitialized(open, enablement)
    if (!open.capture || (!open.host?.length && validHostChain(claimedHostChain))) {
      const explicitExistingHost = !open.host?.length ? validHostChain(claimedHostChain) : undefined
      await writeJsonAtomic(openPath(root), {
        ...open,
        ...(!open.capture ? {
          capture: {
            protocol: context.protocol,
            captureId: context.captureId,
            source: context.source,
            task: context.task,
            openedAt: context.openedAt,
            ...(context.diffExclude?.length ? { diffExclude: context.diffExclude } : {})
          }
        } : {}),
        ...(explicitExistingHost ? { host: explicitExistingHost, hostSource: 'explicit' as const } : {})
      })
    }
    return readJson<OpenTurnState>(openPath(root)).then((value) => value ?? open)
  }
  const openingPrompt = provider === 'qoder' && payload.hook_event_name === 'UserPromptSubmit'
  const transcript = openingPrompt || pendingTranscriptPath ? null : await stableTranscript(
    transcriptPath,
    `${provider}:${sessionId}:capture`,
    provider,
    undefined,
    undefined,
    0,
    undefined,
    sessionId,
    enablement.workspaceRoot
  ).catch(() => null)
  const explicitHost = validHostChain(claimedHostChain)
  const host = explicitHost ?? (ancestryFromPid ? await hostProcessChain(ancestryFromPid, { provider }) : undefined)
  const hostSource = explicitHost
    ? 'explicit' as const
    : host?.length
      ? 'provider-truncated' as const
      : undefined
  const rawOpeningEvent = typeof payload.hook_event_name === 'string' && payload.hook_event_name.trim()
    ? payload.hook_event_name.trim()
    : typeof payload.hookEventName === 'string' && payload.hookEventName.trim()
      ? payload.hookEventName.trim()
      : undefined
  const event = openingPrompt ? 'UserPromptSubmit' : 'CaptureStart'
  const opened = await beginOpenTurn(enablement, provider, sessionId, event, payload, false, false, undefined, context, {
    ...(transcript?.startedAt ? { startedAt: transcript.startedAt } : {}),
    ...(transcript?.userText ? { userText: transcript.userText } : {}),
    ...(transcript?.providerTurnId ? { providerTurnId: transcript.providerTurnId } : {}),
    ...(!pendingTranscriptPath || !synchronousClaim ? { baselineAt: new Date().toISOString() } : {}),
    ...(pendingTranscriptPath ? { pendingQoderTranscriptPath: pendingTranscriptPath } : {})
  }, undefined, host?.length ? host : undefined, undefined, hostSource, rawOpeningEvent ?? event)
  if (openingPrompt) await storeLifecycleEvent(enablement, opened, event, payload)
  return opened
}

export async function quarantineOpenTurn(
  dataRoot: string,
  root: string,
  open: OpenTurnState,
  reason: 'managed_replaced' | 'legacy_migration' | 'superseded_seal_failed'
): Promise<void> {
  await publishQuarantinedOpenTurn(root, {
    ...open,
    quarantinedAt: new Date().toISOString(),
    reason
  })
  await rm(openPath(root), { force: true })
  await updateHealth(dataRoot, { lastError: { at: new Date().toISOString(), message: `recorder turn quarantined: ${reason}` } })
}

export async function storeLifecycleEvent(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: OpenTurnState,
  event: string,
  payload: Record<string, unknown>
): Promise<string> {
  const root = sessionRoot(enablement.dataRoot, open.provider, open.sessionId)
  const id = stableHash({ event, sessionId: open.sessionId, generation: open.generation, payload })
  const contentPolicy = open.toolContentPolicy ?? enablement.config.capture
  const traceEvents = await persistRecorderEventContent(lifecycleTraceEvents({
    provider: open.provider,
    event,
    payload,
    runId: `${open.provider}:${open.sessionId}:${open.generation}`,
    captureOutput: contentPolicy.toolOutput === 'summary',
    toolContentPolicy: contentPolicy
  }), contentPolicy, 'lifecycle_hook', enablement.dataRoot)
  const stored: StoredLifecycleEvent = {
    schemaVersion: 1,
    id,
    event,
    observedAt: observedNow(),
    traceEvents,
    ...(transcriptPathOf(payload) ? { transcriptPath: transcriptPathOf(payload) } : {})
  }
  await writeJsonAtomic(join(turnRoot(root, open.generation), 'events', `${id}.json`), stored, { sync: false })
  const transcriptPath = subagentScopedPayload(payload) ? undefined : transcriptPathOf(payload)
  const piTranscriptAnchor = open.provider === 'pi' ? piTranscriptAnchorOf(payload) : undefined
  if (piTranscriptAnchor) {
    open.piTranscriptAnchor = { ...open.piTranscriptAnchor, ...piTranscriptAnchor }
    await writeJsonAtomic(openPath(root), open, { sync: false })
  }
  if (!open.pendingQoderTranscriptPath && transcriptPath && transcriptPath !== open.transcriptPath) {
    open.transcriptPath = transcriptPath
    // The path can appear after this turn opened. The turn's own rows are somewhere earlier in that
    // file and the recorder cannot prove where, so this is `null` (unknown), not `0` (from the top).
    open.transcriptStartOffset = null
    await writeJsonAtomic(openPath(root), open, { sync: false })
  }
  return id
}


export function degradeEvidenceSections(evidence: TurnEvidence, reason: string): void {
  const source = evidence.tools.source
  if (evidence.tools.value) evidence.tools = partial(evidence.tools.value, source, reason)
  if (evidence.skills.value) evidence.skills = partial(evidence.skills.value, source, reason)
  if (evidence.mcps.value) evidence.mcps = partial(evidence.mcps.value, source, reason)
  if (evidence.files.value) evidence.files = partial(evidence.files.value, source, reason)
  if (evidence.errors.value) evidence.errors = partial(evidence.errors.value, source, reason)
  if (evidence.usage.value) evidence.usage = partial(evidence.usage.value, source, reason)
  if (evidence.hooks.value) evidence.hooks = partial(evidence.hooks.value, source, reason)
  if (evidence.compactions?.value) evidence.compactions = partial(evidence.compactions.value, source, reason)
  if (evidence.modelSegments?.value) evidence.modelSegments = partial(evidence.modelSegments.value, source, reason)
  if (evidence.dangerousOperations.value) {
    evidence.dangerousOperations = partial(evidence.dangerousOperations.value, source, reason)
  }
  if (evidence.modelTiming?.value && evidence.modelTiming.value.method !== 'provider_api') {
    evidence.modelTiming = partial(evidence.modelTiming.value, evidence.modelTiming.source, reason)
  }
}

export async function persistRecorderEventContent(
  events: TraceEvent[],
  policy: ToolContentPolicy,
  source: string,
  dataRoot: string
): Promise<TraceEvent[]> {
  const tools = await persistToolEventContent(
    events, policy, source,
    (content, encoding) => writeRecorderContent(dataRoot, content, encoding)
  )
  return persistModelEventContent(
    tools, source,
    (content, encoding) => writeRecorderContent(dataRoot, content, encoding)
  )
}

export async function persistTurnDiffContent(
  dataRoot: string,
  snapshots: import('../../shared/trace.js').TurnDiffSnapshot[]
): Promise<import('../../shared/trace.js').TurnDiffSnapshot[]> {
  const prepared = snapshots.map((snapshot) => snapshot.files.map((file) => file.patch
    ? captureToolContent(file.patch, { source: 'git_turn_diff', maxBytes: null, sourceCompleteness: 'complete' })
    : undefined))
  const occurrence = new Map<string, number>()
  const unique: string[] = []
  const slotOf: number[][] = snapshots.map((snapshot) => snapshot.files.map(() => -1))
  snapshots.forEach((snapshot, snapshotIndex) => {
    snapshot.files.forEach((_, fileIndex) => {
      const content = prepared[snapshotIndex][fileIndex]?.content
      if (content === undefined) return
      let slot = occurrence.get(content)
      if (slot === undefined) {
        slot = unique.length
        unique.push(content)
        occurrence.set(content, slot)
      }
      slotOf[snapshotIndex][fileIndex] = slot
    })
  })
  const refs = await Promise.all(unique.map((content) => writeRecorderContent(dataRoot, content, 'utf8')))
  return snapshots.map((snapshot, snapshotIndex) => ({
    ...snapshot,
    files: snapshot.files.map((file, fileIndex) => {
      const full = prepared[snapshotIndex][fileIndex]
      if (full === undefined) return file
      const patchContent = { ...full, contentRef: refs[slotOf[snapshotIndex][fileIndex]] }
      const { patch: _patch, ...metadata } = file
      return {
        ...metadata,
        patchContent,
        patchStatus: patchContent.storage === 'complete' ? 'captured' as const : 'truncated' as const
      }
    })
  }))
}
