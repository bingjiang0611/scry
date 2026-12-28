import { join } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import type { ParsedTurn } from '../normalize'
import type { ProviderContext, ProviderId } from '../../shared/provider'
import type { ActiveRun } from '../../shared/trace'
import type { createAppSessionStore } from '../app-store'
import type { ProviderRegistry } from '../providers/registry'
import type { SessionSelection } from './session-selection'
import type { SessionHistoryPageRequest, SessionHistoryPage, LoadedSessionTurn } from '../session-history'
import type { TraceArchive } from '../transcript-archive'
import type { PiNativeHistorySnapshot } from '../pi-native-history'
import type { SessionHistoryCache } from './history-older'
import { PerformanceTrace as PerformanceTraceImpl } from '../performance-timing'
import { readTraceArchiveAsync, readTraceArchiveMetadataAsync, readTraceArchiveTurnsAsync, resolveTranscriptPath } from '../transcript-archive'
import { readCachedTranscript } from '../transcript-parser'
import { readPiNativeHistorySnapshot, reconcilePiNativeHistory } from '../pi-native-history'
import { readCompleteArchiveForNativeReconciliation, mergeSessionTurns, hydrateSessionHistoryPage, sessionHistoryPage, sessionArchiveIsPageable } from '../session-history'
import { readSelectedArchivePageTurns } from '../session-history-page-projection'
import { persistTraceToolEvents } from '../trace-tool-content'
import { sessionLoadMatchesRun } from '../session-diff'
import { appSessionCanResume } from '../app-store'
import { historyCopy } from '../../shared/constants/copy'
import { readSessionArchive } from './history-archive'
import { loadClaudeHookConfig, loadCodexHookConfig } from '../hook-config'
import { rememberSessionProjectAfterLoad } from './history-project-recency'
import { readHistoryCatalogEntry, type ReadProjectedHistorySession } from './history-catalog'
import { applyPiTaskStatusToTurns, readPiTaskStatus } from '../pi-task-status-store'
import { createPiProfileRuntime } from './pi-profiles'
import { isLegacyRotomReadProfile } from '../legacy-rotom-binding'

export interface LoadSessionDependencies {
  handleTrusted: <TArgs extends unknown[], TResult>(channel: string, listener: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult) => void
  appSessionStore: () => ReturnType<typeof createAppSessionStore>
  getLoadSessionAbortController: () => AbortController | null
  setLoadSessionAbortController: (controller: AbortController | null) => void
  nextLoadSessionRevision: () => number
  getLoadSessionRevision: () => number
  getSessionHistoryCache: () => SessionHistoryCache | null
  setSessionHistoryCache: (cache: SessionHistoryCache | null) => void
  providerContextKey: (providerId: ProviderId, cwd: string, agentProfileId?: string) => string
  resolveKnownProjectDirectory: (cwd: string) => string
  providerRegistry: Pick<ProviderRegistry, 'enrichSession'>
  getRuns: () => { unsettledStates: () => ActiveRun[]; get: (runId: string) => { control: { settled: Promise<void> } } | undefined }
  readProjectedSession?: ReadProjectedHistorySession
  boundedActiveRun?: (run: ActiveRun) => ActiveRun
  rememberProject: (cwd: string) => void
  homeDir: string
  userDataDir: string
  isShuttingDown: () => boolean
  applySelection: (selection: SessionSelection) => void
  reportSelection?: boolean
  pageWithHookCommands: (page: SessionHistoryPage, hookConfig: ReturnType<typeof loadClaudeHookConfig> | null) => SessionHistoryPage
  markIncompleteArchivePage: (page: SessionHistoryPage, issue: string | undefined) => SessionHistoryPage
  sessionHistoryCacheKey: (payload: ProviderContext, cwd: string) => string
}

export function registerLoadSessionHandler(deps: LoadSessionDependencies): void {
  const {
    handleTrusted,
    appSessionStore,
    getLoadSessionAbortController,
    setLoadSessionAbortController,
    nextLoadSessionRevision,
    getLoadSessionRevision,
    getSessionHistoryCache,
    setSessionHistoryCache,
    providerContextKey,
    resolveKnownProjectDirectory,
    providerRegistry,
    getRuns,
    rememberProject,
    homeDir,
    userDataDir,
    isShuttingDown,
    pageWithHookCommands,
    markIncompleteArchivePage,
    sessionHistoryCacheKey,
    applySelection,
    reportSelection
  } = deps
  const legacyRotomProfiles = createPiProfileRuntime({ userDataDir })
  const resolveLegacyRotomProfile = async (id: string) => {
    const profile = await legacyRotomProfiles.resolveLegacyRotomProfile(id)
    return profile ? { id: profile.id } : undefined
  }
  handleTrusted('agent:loadSession', (_e, payload: ProviderContext, request?: SessionHistoryPageRequest) => load(payload, request, true))
  async function load(payload: ProviderContext, request: SessionHistoryPageRequest | undefined, reread: boolean): Promise<SessionHistoryPage | { page: SessionHistoryPage; selection: SessionSelection } | null> {
    if (!payload.externalSessionId) return null
    const perf = new PerformanceTraceImpl('session_history.load', { provider: payload.providerId })
    getLoadSessionAbortController()?.abort(new Error('session history request superseded'))
    const requestController = new AbortController()
    setLoadSessionAbortController(requestController)
    const { signal } = requestController
    try {
      const requestRevision = nextLoadSessionRevision()
      const { session: catalogSession, projection, cwd, matches, workspaceMissing } = readHistoryCatalogEntry(
        payload, resolveKnownProjectDirectory, () => appSessionStore().load(), deps.readProjectedSession
      )
      perf.mark('catalog', { matches })
      const enrich = (turns: ParsedTurn[]) => workspaceMissing ? turns : providerRegistry.enrichSession(
        { providerId: payload.providerId, agentProfileId: payload.agentProfileId, cwd, externalSessionId: payload.externalSessionId },
        turns
      )
      const fp =
        payload.providerId === 'claude' && cwd
          ? resolveTranscriptPath({ cwd, sessionId: payload.externalSessionId, userDataDir })
          : null
      const archiveArgs = { cwd, sessionId: payload.externalSessionId, providerId: payload.providerId, userDataDir }
      const archiveProfile = payload.providerId !== 'pi' && payload.providerId !== 'rotom' && typeof payload.agentProfileId === 'string'
        ? { agentProfileId: payload.agentProfileId }
        : {}
      const archivePaged = sessionArchiveIsPageable(payload.providerId, fp)
      const matchingRuns = getRuns().unsettledStates()
        .filter((run) => sessionLoadMatchesRun(run, {
          providerId: payload.providerId, agentProfileId: payload.agentProfileId, cwd,
          externalSessionId: payload.externalSessionId
        }))
        .map((run) => ({ runId: run.runId, done: run.done, settled: getRuns().get(run.runId)!.control.settled }))
      const { archivePage, archived } = await readSessionArchive({
        userDataDir, cwd, sessionId: payload.externalSessionId, providerId: payload.providerId,
        agentProfileId: payload.agentProfileId, request, transcriptPath: fp, runs: matchingRuns, signal
      })
      perf.mark('archive_read', {
        archiveTurns: archived?.turns.length ?? 0,
        archiveTurnFilesRead: archivePage?.turnFilesRead ?? archived?.turns.length ?? 0
      })
      const taskStatus = payload.providerId === 'pi' || payload.providerId === 'rotom'
        ? await readPiTaskStatus({
          userDataDir, providerId: payload.providerId, agentProfileId: payload.agentProfileId,
          cwd, sessionId: payload.externalSessionId
        })
        : null
      signal.throwIfAborted()
      if (archived) {
        for (const turn of archived.turns) {
          turn.items = await persistTraceToolEvents(userDataDir, cwd, turn.items)
          signal.throwIfAborted()
        }
        applyPiTaskStatusToTurns(archived.turns, taskStatus)
      }
      perf.mark('archive', {
        archiveTurns: archived?.turns.length ?? 0,
        archiveTotalTurns: archivePage?.totalTurns ?? archived?.turns.length ?? 0,
        archiveTurnFilesRead: archivePage?.turnFilesRead ?? archived?.turns.length ?? 0
      })
      let turns: ParsedTurn[] = []
      let transcriptBytes = 0
      let transcriptParsedBytes = 0
      let transcriptCache = 'unavailable'
      if (fp) {
        try {
          if (isShuttingDown()) throw new Error('transcript parser disposed')
          const parsed = await readCachedTranscript({
            path: fp,
            runId: payload.externalSessionId,
            contextKey: providerContextKey(payload.providerId, cwd, payload.agentProfileId),
            signal
          })
          turns = parsed.turns
          transcriptBytes = parsed.bytes
          transcriptParsedBytes = parsed.parsedBytes
          transcriptCache = parsed.cache
        } catch (error) {
          signal.throwIfAborted()
          if (!archived) throw error
        }
      }
      for (const turn of turns) {
        turn.items = await persistTraceToolEvents(userDataDir, cwd, turn.items)
        signal.throwIfAborted()
      }
      perf.mark('transcript', {
        transcriptTurns: turns.length, transcriptBytes, transcriptParsedBytes,
        transcriptCacheHit: transcriptCache === 'hit' ? 1 : 0,
        transcriptIncremental: transcriptCache === 'incremental' ? 1 : 0
      })
      signal.throwIfAborted()
      let nativeTurns: LoadedSessionTurn[] | null = null
      let nativeSnapshot: PiNativeHistorySnapshot | null = null
      let nativeReadNotice: string | undefined
      const legacyRotom = payload.providerId === 'pi' &&
        await isLegacyRotomReadProfile(payload.agentProfileId, resolveLegacyRotomProfile)
      if ((payload.providerId === 'pi' || payload.providerId === 'rotom') && matchingRuns.length === 0) {
        let native: LoadedSessionTurn[] | null = null
        try {
          nativeSnapshot = await readPiNativeHistorySnapshot({
            sessionRoot: join(homeDir, '.pi', 'agent', 'sessions'),
            cwd, sessionId: payload.externalSessionId, providerId: payload.providerId, signal,
            ...(legacyRotom ? { legacyRotom: true } : {})
          })
          native = nativeSnapshot?.turns ?? null
        } catch (error) {
          signal.throwIfAborted()
          if (!archived) throw error
          nativeReadNotice = historyCopy.nativeArchiveFallback(error instanceof Error ? error.message : String(error))
        }
        if (native && !archived) nativeTurns = native
        else if (native) {
          const completeArchive = await readTraceArchiveMetadataAsync(archiveArgs, signal) ??
            await readCompleteArchiveForNativeReconciliation(
              archivePage,
              () => readTraceArchiveAsync(archiveArgs, signal)
            )
          if (requestRevision !== getLoadSessionRevision()) return null
          nativeTurns = reconcilePiNativeHistory(native, mergeSessionTurns([], completeArchive,
            { userDataDir }, { hydrateAttachments: false }))
        }
        if (nativeSnapshot && nativeTurns === null) nativeTurns = nativeSnapshot.turns
        if (nativeTurns) applyPiTaskStatusToTurns(nativeTurns, taskStatus)
        if (nativeSnapshot && nativeTurns) {
          const nativeByRunId = new Map(nativeSnapshot.turns.map((turn) => [turn.runId!, turn]))
          const reconciledByRunId = new Map(nativeTurns.map((turn) => [turn.runId!, turn]))
          const hydrateNative = nativeSnapshot.hydrate
          nativeSnapshot = {
            ...nativeSnapshot,
            hydrate: async (runIds, hydrateSignal) => {
              const nativeIds = runIds.filter((runId) => nativeByRunId.has(runId) && reconciledByRunId.get(runId) === nativeByRunId.get(runId))
              return nativeIds.length ? hydrateNative(nativeIds, hydrateSignal) : []
            }
          }
        }
      }
      signal.throwIfAborted()
      perf.mark('native_history', { nativeTurns: nativeTurns?.length ?? 0 })
      if (!fp && !archived && !nativeTurns) {
        perf.finish({ returnedTurns: 0 })
        return null
      }
      const selection: SessionSelection = {
        providerId: payload.providerId,
        ...(payload.agentProfileId !== undefined ? { agentProfileId: payload.agentProfileId } : {}),
        cwd,
        externalSessionId: payload.externalSessionId,
        canResume: !workspaceMissing && appSessionCanResume(catalogSession),
        workspaceMissing,
        loadingUnsettledRun: getRuns().unsettledStates().some((run) => sessionLoadMatchesRun(run, {
          providerId: payload.providerId,
          agentProfileId: payload.agentProfileId,
          cwd,
          externalSessionId: payload.externalSessionId
        }))
      }
      applySelection(selection)
      perf.mark('selection')
      const historyContext = { userDataDir }
      const mergedHistory = nativeTurns ?? mergeSessionTurns(turns, archived, historyContext, { hydrateAttachments: false })
      perf.mark('merge_turns', { mergedTurns: mergedHistory.length })
      const merged: LoadedSessionTurn[] = nativeTurns ?? await enrich(mergedHistory)
      if (archivePage && !archivePage.sourceComplete && merged.length) {
        const last = merged[merged.length - 1]
        last.errorHint = [last.errorHint, historyCopy.incompleteArchive]
          .filter(Boolean).join('\n')
      }
      if (nativeReadNotice && merged.length) {
        const last = merged[merged.length - 1]
        last.errorHint = [last.errorHint, nativeReadNotice].filter(Boolean).join('\n')
      }
      perf.mark('merge', { mergedTurns: merged.length })
      signal.throwIfAborted()
      const hookConfig =
        workspaceMissing ? null : cwd && payload.providerId === 'claude'
          ? loadClaudeHookConfig(cwd, homeDir)
          : payload.providerId === 'codex'
            ? cwd ? loadCodexHookConfig(cwd, homeDir) : null
            : null
      setSessionHistoryCache({
        revision: requestRevision,
        key: sessionHistoryCacheKey(payload, cwd),
        turns: merged,
        transcriptTurns: turns,
        archive: archived,
        context: historyContext,
        archiveSourceComplete: archivePage?.sourceComplete ?? true,
        archiveSourceIssue: archivePage?.sourceIssue,
        ...(archiveProfile.agentProfileId !== undefined ? { archiveProfileId: archiveProfile.agentProfileId } : {}),
        ...(!nativeSnapshot && archivePaged ? {
          archiveSource: archiveArgs,
          archiveSnapshotTotalTurns: archivePage?.totalTurns ?? archived?.turns.length ?? 0
        } : {}),
        ...(nativeSnapshot ? { nativeHydrator: (runIds) => nativeSnapshot!.hydrate(runIds) } : {}),
        hookConfig,
        ...(workspaceMissing ? { missingWorkspaceCwd: cwd } : {})
      })
      const unhydratedPage: SessionHistoryPage = archivePage && !nativeTurns
        ? {
          turns: merged,
          offset: archivePage.offset,
          totalTurns: archivePage.totalTurns,
          hasOlder: archivePage.hasOlder,
          sourceComplete: archivePage.sourceComplete,
          completeness: archivePage.hasOlder || !archivePage.sourceComplete ? 'partial' : 'complete'
        }
        : sessionHistoryPage(merged, { before: undefined, limit: request?.limit })
      let selectedPage = unhydratedPage
      let selectedArchive: TraceArchive | null = archived
      if (nativeSnapshot) {
        const selectedRunIds = unhydratedPage.turns.map((turn) => turn.runId!).filter((runId): runId is string => !!runId)
        const selectedArchiveTurns = await readSelectedArchivePageTurns(
          archiveProfile.agentProfileId === undefined ? archivePage?.archive ?? null : null,
          selectedRunIds,
          (missing) => readTraceArchiveTurnsAsync(archiveArgs, missing, signal)
        )
        if (requestRevision !== getLoadSessionRevision()) return null
        applyPiTaskStatusToTurns(selectedArchiveTurns, taskStatus)
        const selectedArchiveLoaded = mergeSessionTurns([], selectedArchiveTurns.length > 0 ? {
          version: 3,
          cwd,
          sessionId: payload.externalSessionId,
          providerId: payload.providerId,
          turns: selectedArchiveTurns
        } : null, historyContext, { hydrateAttachments: false })
        const hydratedArchiveByRunId = new Map(selectedArchiveLoaded.map((turn) => [turn.runId!, turn]))
        let hydratedNative: LoadedSessionTurn[] = []
        let nativeHydrationFailed = false
        try {
          hydratedNative = await nativeSnapshot.hydrate(selectedRunIds, signal)
          if (requestRevision !== getLoadSessionRevision()) return null
        } catch (error) {
          signal.throwIfAborted()
          if (!archived) throw error
          nativeHydrationFailed = true
          nativeReadNotice = [nativeReadNotice, historyCopy.nativeBodyFallback(error instanceof Error ? error.message : String(error))]
            .filter(Boolean).join('\n')
        }
        const hydratedByRunId = new Map(hydratedNative.map((turn) => [turn.runId!, turn]))
        const canonicalFallbackArchive = archivePage?.archive ?? archived
        if (canonicalFallbackArchive) applyPiTaskStatusToTurns(canonicalFallbackArchive.turns, taskStatus)
        const canonicalFallbackLoaded = mergeSessionTurns([], canonicalFallbackArchive, historyContext, { hydrateAttachments: false })
        selectedPage = nativeHydrationFailed
          ? {
            turns: canonicalFallbackLoaded,
            offset: archivePage?.offset ?? 0,
            totalTurns: archivePage?.totalTurns ?? canonicalFallbackLoaded.length,
            hasOlder: Boolean(archivePage?.hasOlder),
            sourceComplete: archivePage?.sourceComplete,
            completeness: archivePage?.hasOlder || archivePage?.sourceComplete === false ? 'partial' : 'complete'
          }
          : {
            ...unhydratedPage,
            turns: unhydratedPage.turns.map((turn) =>
              hydratedArchiveByRunId.get(turn.runId!) ?? hydratedByRunId.get(turn.runId!) ?? turn)
          }
        selectedArchive = nativeHydrationFailed
          ? canonicalFallbackArchive
          : selectedArchiveTurns.length > 0 ? {
            version: 3,
            cwd,
            sessionId: payload.externalSessionId,
            providerId: payload.providerId,
            turns: selectedArchiveTurns
          } : archived
        if (archivePage && !archivePage.sourceComplete) {
          selectedPage = markIncompleteArchivePage(selectedPage, archivePage.sourceIssue)
        }
        if (nativeHydrationFailed) {
          if (requestRevision !== getLoadSessionRevision() || getSessionHistoryCache()?.revision !== requestRevision) return null
          setSessionHistoryCache({
            ...getSessionHistoryCache()!,
            turns: canonicalFallbackLoaded,
            archive: canonicalFallbackArchive,
            nativeHydrator: undefined,
            archiveSource: archiveArgs,
            archiveSnapshotTotalTurns: selectedPage.totalTurns
          })
          if (selectedPage.turns.length && nativeReadNotice) {
            const last = selectedPage.turns[selectedPage.turns.length - 1]
            selectedPage.turns[selectedPage.turns.length - 1] = {
              ...last,
              errorHint: [last.errorHint, nativeReadNotice].filter(Boolean).join('\n')
            }
          }
        }
        const enriched = await enrich(selectedPage.turns as ParsedTurn[])
        if (requestRevision !== getLoadSessionRevision()) return null
        selectedPage = { ...selectedPage, turns: enriched as LoadedSessionTurn[] }
      }
      signal.throwIfAborted()
      if (requestRevision !== getLoadSessionRevision() || getSessionHistoryCache()?.revision !== requestRevision) return null
      const page = hydrateSessionHistoryPage(
        selectedPage,
        turns,
        selectedArchive,
        historyContext
      )
      perf.mark('page_hydration', { returnedTurns: page.turns.length })
      const result = pageWithHookCommands(workspaceMissing ? { ...page, workspaceMissing: true } : page, hookConfig)
      if (projection) {
        const active = getRuns().unsettledStates().find((run) => !run.done && sessionLoadMatchesRun(run, {
          providerId: payload.providerId, agentProfileId: payload.agentProfileId, cwd,
          externalSessionId: payload.externalSessionId
        }))
        // Turns were read before this check: a run that ended in between is in neither. Read again once it is archived.
        const ended = matchingRuns.filter((run) => !run.done && run.runId !== active?.runId && !result.turns.some((turn) => turn.runId === run.runId))
        if (reread && ended.length) {
          await Promise.all(ended.map((run) => run.settled))
          perf.finish({ endedDuringRead: ended.length }, 'cancelled')
          signal.throwIfAborted()
          return load(payload, request, false)
        }
        result.projection = { ...projection, activeRun: active ? deps.boundedActiveRun?.(active) ?? active : null }
      }
      perf.finish({ totalTurns: page.totalTurns, returnedTurns: result.turns.length })
      if (!workspaceMissing && cwd) rememberSessionProjectAfterLoad(payload.providerId, cwd, rememberProject)
      return reportSelection ? { page: result, selection } : result
    } catch (error) {
      perf.finish(undefined, signal.aborted ? 'cancelled' : 'error')
      throw error
    } finally {
      perf.finish(undefined, 'unavailable')
    }
  }


}
