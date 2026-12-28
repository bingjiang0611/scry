import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { unavailable, type Evidence } from '../shared/turn-record'
import { discoverTraceArchiveSessionsAsync, resolveTranscriptPath, transcriptDir, transcriptPath } from '../main/transcript-archive'
import { trustedOwnedFile } from '../main/transcript-archive-paths'
import { isSessionProviderId, type createAppSessionStore } from '../main/app-store'
import type { createWorkspaceRuntime } from '../main/bootstrap/workspace-runtime'
import { locatePiNativeSession, piNativeSessionDirectory } from '../main/pi-native-history'
import { createPiProfileRuntime } from '../main/bootstrap/pi-profiles'
import { isLegacyRotomReadProfile } from '../main/legacy-rotom-binding'
import { matchesPiIdentity } from './orchestration-native-source'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { CatalogSubscriptionScans } from '../host-runtime/orchestration/catalog-subscription-scans'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { lookupBoundSessionKey } from '../host-runtime/orchestration/native-session-bindings'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import type { SessionDiscoverPayload } from '../host-runtime/orchestration/orchestrator-commands'
import {
  captureTranscriptInterval, catalogFrontierKey, readTranscriptExtent, resolveTranscriptInterval,
  type TranscriptExtent, type TranscriptSource
} from '../host-runtime/orchestration/transcript-interval'
import type { SessionProjectionRow } from '../host-runtime/orchestration/types'
import { isSessionKeyTombstoned, wasNativeSourceDeleted } from '../host-runtime/orchestration/native-session-lookup'
import { isWithdrawableSession } from '../host-runtime/orchestration/orchestrator-handlers'

interface CatalogScanOptions {
  sink: EventSink
  homeDir: string
  userDataDir: string
  workspaces(): Iterable<string>
  isActive(session: SessionProjectionRow): boolean
  onDiscovered?(session: SessionDiscoverPayload): void
  log(message: string): void
}

interface ObservedTranscript {
  source: TranscriptSource
  extent: TranscriptExtent
  reference?: string
}

interface StoredTranscript {
  source: TranscriptSource
  extent: { device: string; inode: string; mtimeNs: string; birthtimeNs: string; size: number }
  reference?: string
}

function encodeFrontier(observed: ObservedTranscript | null): string {
  if (!observed) return 'null'
  const { device, inode, mtimeNs, birthtimeNs, size } = observed.extent
  return JSON.stringify({
    ...observed, extent: {
      device: String(device), inode: String(inode), mtimeNs: String(mtimeNs), birthtimeNs: String(birthtimeNs), size
    }
  } satisfies StoredTranscript)
}

function decodeFrontier(value: string | undefined): ObservedTranscript | undefined {
  if (!value) return undefined
  const row = JSON.parse(value) as StoredTranscript | null
  if (!row) return undefined
  const { device, inode, mtimeNs, birthtimeNs, size } = row.extent
  return { ...row, extent: { device: BigInt(device), inode: BigInt(inode), mtimeNs: BigInt(mtimeNs), birthtimeNs: BigInt(birthtimeNs), size } }
}

function sameExtent(previous: TranscriptExtent, current: TranscriptExtent): boolean {
  return previous.device === current.device && previous.inode === current.inode &&
    previous.size === current.size && previous.mtimeNs === current.mtimeNs
}

const SAFE_SOURCE_REASONS = new Set([
  'Pi 原生会话文件身份不唯一',
  'Pi 原生会话路径越界或不是普通文件'
])

class SourcePathError extends Error {
  readonly reason: string

  constructor(error: unknown) {
    const reason = safeErrorLabel(error, 'transcript_unavailable')
    super(reason)
    this.name = 'SourcePathError'
    this.reason = reason
  }
}

function safeErrorLabel(error: unknown, fallback: string): string {
  if (error instanceof SourcePathError) return error.reason
  if (error instanceof Error && SAFE_SOURCE_REASONS.has(error.message)) return error.message
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : fallback
}

function isAmbiguousBinding(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === 'orchestration_binding_ambiguous'
}

async function withSourcePath<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new SourcePathError(error)
  }
}

async function listNativeEntries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Watches Provider files already under authorized roots. Only metadata and evidence
 * references go to the command log. The content channel owns history pages. */
export function createCatalogScanWork(options: CatalogScanOptions) {
  const { sink, homeDir, userDataDir } = options
  const seen = new Map<string, ObservedTranscript>()
  const lastObservation = (sessionKey: string): ObservedTranscript | undefined =>
    seen.get(sessionKey) ?? decodeFrontier(sink.getMeta(catalogFrontierKey(sessionKey)))
  const piRoot = join(homeDir, '.pi', 'agent', 'sessions')
  const legacyRotomProfiles = createPiProfileRuntime({ userDataDir })
  const isLegacyRotomProfile = (profile: string | null | undefined) =>
    isLegacyRotomReadProfile(profile ?? undefined, async (id) => {
      const resolved = await legacyRotomProfiles.resolveLegacyRotomProfile(id)
      return resolved ? { id: resolved.id } : undefined
    })
  const onError = (error: unknown): void => {
    options.log(`daemon.catalog-scan ${safeErrorLabel(error, 'unavailable')}`)
  }
  const getKey = (provider: string, cwd: string, nativeSessionId: string): string => {
    // A conversation owns this native transcript under its App key; the binding table says which key.
    const bound = lookupBoundSessionKey(sink, { sessionId: nativeSessionId, provider, profile: null, cwd })
    if (bound && sink.getSession(bound)) return bound
    // A profile-owned session already owns this native transcript; a second key would publish it twice.
    // The unprofiled row still wins when both exist, so a scan keeps writing to the key it created.
    const selected = sink.handle.db.prepare(
      `SELECT session_key AS key FROM orch_p_session
       WHERE provider = ? AND cwd = ? AND conversation_id IS NULL
         AND (json_extract(catalog, '$.nativeSessionId') = ? OR (catalog IS NULL AND session_key = ?))
       ORDER BY profile IS NOT NULL
       LIMIT 1`
    ).get(provider, cwd, nativeSessionId, nativeSessionId) as { key: string } | undefined
    return selected?.key ?? `native:${sha256Hex(canonicalJson([provider, cwd, nativeSessionId]))}`
  }
  const publish = (payload: SessionDiscoverPayload, at: number, observation?: ObservedTranscript | null): void => {
    if (!sink.handle.db.open || sink.isWriteIndeterminate()) return
    const existing = sink.getSession(payload.sessionKey)
    if (!existing && payload.provider && payload.catalog?.nativeSessionId && wasNativeSourceDeleted(sink, {
      sessionId: payload.catalog.nativeSessionId, provider: payload.provider, profile: null, cwd: payload.cwd
    })) return
    // B2: tombstones come from the binding table so a pruned event log cannot resurrect a session.
    if (!existing && isSessionKeyTombstoned(sink, payload.sessionKey)) return
    const payloadSha256 = sha256Hex(canonicalJson(payload))
    // R13: the receipt is keyed on the payload *and* the observed extent. Content that changes
    // A -> B -> A produced the same payload id, so the return to A was dropped as a duplicate command;
    // an unchanged scan of the same file state still reuses its receipt (B4).
    const observationKey = observation
      ? sha256Hex(canonicalJson([
        payloadSha256,
        observation.extent.device.toString(), observation.extent.inode.toString(),
        observation.extent.size, observation.extent.mtimeNs.toString()
      ])).slice(0, 16)
      : payloadSha256.slice(0, 16)
    const result = sink.runInBatchTransaction(() => {
      const update = sink.execute({
        type: 'session.discover',
        commandId: `catalog-scan:${payload.sessionKey}:${observationKey}`,
        actor: 'system',
        scope: 'system',
        at,
        payload,
        payloadSha256
      })
      if (update.kind === 'accepted' && observation !== undefined) {
        sink.setMeta(catalogFrontierKey(payload.sessionKey), encodeFrontier(observation))
      }
      return update
    })
    if (result.kind === 'accepted' && !existing) options.onDiscovered?.(payload)
  }

  const readSource = async (source: TranscriptSource, session: SessionDiscoverPayload): Promise<void> => {
    const observed = lastObservation(session.sessionKey)
    const previous = observed?.source.provider === source.provider &&
      observed.source.nativeSessionId === source.nativeSessionId && observed.source.path === source.path
      ? observed : undefined
    const current = await withSourcePath(() => readTranscriptExtent(source))
    if (!current) {
      if (previous) {
        seen.delete(session.sessionKey)
        publish({ ...session, transcript: unavailable('source_removed', previous.reference ? [previous.reference] : []) }, Date.now(), null)
      }
      return
    }
    if (previous && previous.source.path === source.path && sameExtent(previous.extent, current)) return
    if (!trustedOwnedFile(homeDir, source.path)) return
    const matches = await withSourcePath(async () => source.provider === 'claude'
      ? resolveTranscriptPath({ cwd: session.cwd, sessionId: source.nativeSessionId, userDataDir, home: homeDir }) === source.path
      : await matchesPiIdentity(source.path, session.cwd, source.nativeSessionId))
    if (!matches) return

    let transcript: Evidence<string>
    if (previous?.reference && previous.extent.size === current.size) {
      const reference = previous.reference
      const verified = await withSourcePath(() => resolveTranscriptInterval(source, reference))
      if (verified.status === 'available') {
        seen.set(session.sessionKey, { ...previous, extent: current })
        return
      }
      // R13: the size is unchanged but the bytes are not, so the stored reference no longer describes
      // the file. Recapture it instead of publishing the old reference as if it were still evidence.
      transcript = await withSourcePath(() => captureTranscriptInterval(source, undefined, current))
    } else {
      transcript = await withSourcePath(() => captureTranscriptInterval(source, previous?.extent, current))
    }
    seen.delete(session.sessionKey)
    const observation = { source, extent: current, reference: transcript.value ?? previous?.reference }
    seen.set(session.sessionKey, observation)
    if (seen.size > 128) seen.delete(seen.keys().next().value!)
    publish({
      ...session,
      transcript,
      ...(transcript.status === 'available' ? { evidence: transcript.source } : {})
    }, Number(current.mtimeNs / 1_000_000n), observation)
  }

  function markSourceUnavailable(
    sessionKey: string,
    session: SessionProjectionRow,
    error: unknown,
    observed: ObservedTranscript | undefined
  ): void {
    if (observed) {
      seen.delete(sessionKey)
      sink.setMeta(catalogFrontierKey(sessionKey), encodeFrontier(null))
    }
    onError(error)
    publish({
      sessionKey: session.sessionKey,
      provider: session.provider,
      ...(session.conversationId ? { conversationId: session.conversationId } : {}),
      profile: session.profile,
      cwd: session.cwd ?? '',
      ...(session.catalog ? { catalog: session.catalog } : {}),
      transcript: unavailable(
        safeErrorLabel(error, 'transcript_unavailable'),
        observed?.reference ? [observed.reference] : [],
        ['transcript_unavailable']
      )
    }, Date.now())
  }

  async function scanDetail(sessionKey: string, opening: boolean): Promise<void> {
    if (!sink.handle.db.open || sink.isWriteIndeterminate()) return
    const session = sink.getSession(sessionKey)
    if (!session || !session.cwd || (!opening && options.isActive(session))) return
    const { cwd, provider, profile } = session
    if (provider !== 'claude' && provider !== 'pi' && provider !== 'rotom') return
    const bound = readBoundNativeSession(sink.handle.db, sessionKey)
    if (provider === 'rotom' && (!bound || bound.provider !== 'rotom' || bound.cwd !== cwd)) return
    const legacyRotom = provider === 'pi' && bound?.provider === 'pi' && bound.cwd === cwd &&
      await isLegacyRotomProfile(bound.profile)
    // Conversation rows keep their own projection; only verified managed Rotom bindings get transcript evidence.
    if (session.conversationId && provider !== 'rotom' && !legacyRotom) return
    const nativeSessionId = bound?.nativeSessionId ??
      (session.catalog ? session.catalog.nativeSessionId : session.sessionKey)
    if (!nativeSessionId) return
    if (![...options.workspaces()].includes(cwd)) return
    const observed = lastObservation(sessionKey)
    const known = observed?.source.provider === provider && observed.source.nativeSessionId === nativeSessionId ? observed : undefined
    let path = known?.source.path
    if (!path && provider === 'claude') path = transcriptPath(cwd, nativeSessionId, homeDir)
    if (!path && (provider === 'pi' || provider === 'rotom')) {
      try {
        path = await withSourcePath(async () => (await locatePiNativeSession({
          sessionRoot: piRoot, cwd, sessionId: nativeSessionId, providerId: provider,
          ...(legacyRotom ? { legacyRotom: true } : {})
        }))?.canonical)
      } catch (error) {
        if (!(error instanceof SourcePathError)) throw error
        markSourceUnavailable(sessionKey, session, error, known)
        return
      }
    }
    if (!path) return
    try {
      await readSource({ provider, nativeSessionId, path }, { sessionKey, provider, profile, cwd })
    } catch (error) {
      if (!(error instanceof SourcePathError)) throw error
      markSourceUnavailable(sessionKey, session, error, known)
    }
  }

  // The legacy app catalog mirrored a scan's null preview as an empty string.
  // Require scan evidence without assuming discovery was the session's first event.
  function withdrawExternalOnly(): void {
    if (!sink.handle.db.open || sink.isWriteIndeterminate()) return
    const rows = sink.handle.db.prepare(
      `SELECT session.session_key AS sessionKey FROM orch_p_session AS session
       WHERE session.conversation_id IS NULL AND session.catalog IS NOT NULL
         AND json_extract(session.catalog, '$.nativeSessionId') IS NOT NULL
         AND COALESCE(json_extract(session.catalog, '$.preview'), '') = ''
         AND session.last_run_id IS NULL AND session.active_run_id IS NULL AND session.title IS NULL
         AND session.pinned_at IS NULL AND session.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM orch_event AS event
              WHERE event.session_key = session.session_key
                AND event.type = 'session.discovered' AND event.command_id GLOB 'catalog-scan:*'
                AND json_type(event.payload, '$.catalog.preview') = 'null')
         AND NOT EXISTS (SELECT 1 FROM orch_p_run AS run WHERE run.session_key = session.session_key)
         AND NOT EXISTS (SELECT 1 FROM orch_event AS event
           WHERE event.session_key = session.session_key AND event.type = 'session.imported')`
    ).all() as { sessionKey: string }[]
    if (rows.length === 0) return
    sink.runInBatchTransaction(() => {
      for (const { sessionKey } of rows) {
        const session = sink.getSession(sessionKey)
        if (!session || !isWithdrawableSession(session)) continue
        const payload = { sessionKey }
        sink.execute({
          type: 'session.withdraw',
          commandId: `catalog-withdraw-external:${sessionKey}:${session.revSeq}`,
          actor: 'system',
          scope: 'system',
          at: Date.now(),
          payload,
          payloadSha256: sha256Hex(canonicalJson(payload))
        })
      }
    })
  }

  async function scanCatalog(): Promise<void> {
    withdrawExternalOnly()
    const workspaces = new Set(options.workspaces())
    if (workspaces.size === 0) return
    for (const cwd of workspaces) {
      for (const provider of ['claude', 'pi'] as const) {
        const dir = provider === 'claude' ? transcriptDir(cwd, homeDir) : piNativeSessionDirectory(piRoot, cwd)
        const paths = new Map<string, string | null>()
        let entries: Dirent[]
        try {
          entries = await listNativeEntries(dir)
        } catch (error) {
          onError(error)
          continue
        }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl') || (provider === 'pi' && entry.name.startsWith('rotom_')) || !sink.handle.db.open) continue
          const stem = basename(entry.name, '.jsonl')
          const nativeSessionId = provider === 'claude' ? stem : stem.split('_').at(-1)!
          if (!/^[a-f0-9-]{36}$/i.test(nativeSessionId)) continue
          paths.set(nativeSessionId, paths.has(nativeSessionId) ? null : join(dir, entry.name))
        }
        for (const [nativeSessionId, path] of paths) {
          if (!path) continue
          if (!sink.handle.db.open) return
          let sessionKey: string
          try {
            sessionKey = getKey(provider, cwd, nativeSessionId)
          } catch (error) {
            if (!isAmbiguousBinding(error)) throw error
            onError(error)
            continue
          }
          const existing = sink.getSession(sessionKey)
          // Only sessions Scry already knows are followed. A transcript started in a
          // terminal is not listed in the catalog (the behaviour before P4-4).
          if (!existing || options.isActive(existing)) continue
          if (provider === 'pi') {
            const bound = readBoundNativeSession(sink.handle.db, sessionKey)
            // A migrated or managed Rotom conversation keeps its Rotom transcript; a plain Pi
            // session with the same native id still reads its own Pi file.
            if (bound?.cwd === cwd &&
                (bound.provider === 'rotom' || (bound.provider === 'pi' && await isLegacyRotomProfile(bound.profile)))) continue
          }
          try {
            await readSource({ provider, nativeSessionId, path }, { sessionKey, provider, cwd })
          } catch (error) {
            if (!(error instanceof SourcePathError)) throw error
            onError(error)
          }
        }
      }
    }
    // Rotom sessions are followed only through a known managed binding, never by scanning
    // the shared Pi directory. Verified legacy pi:rotom bindings keep being scanned for old history.
    const knownRows = sink.handle.db.open ? sink.handle.db.prepare(
      `SELECT DISTINCT session_key AS sessionKey, provider, profile FROM orch_binding
       WHERE deleted_at IS NULL AND is_current = 1
         AND (provider = 'rotom' OR (provider = 'pi' AND profile <> '' AND profile <> 'pi:default'))`
    ).all() as Array<{ sessionKey: string; provider: string; profile: string }> : []
    const knownSessions = new Set<string>()
    for (const row of knownRows) {
      if (row.provider === 'rotom' || (row.provider === 'pi' && await isLegacyRotomProfile(row.profile))) {
        knownSessions.add(row.sessionKey)
      }
    }
    for (const sessionKey of knownSessions) {
      if (!sink.handle.db.open) return
      const session = sink.getSession(sessionKey)
      if (!session?.cwd || !workspaces.has(session.cwd) || options.isActive(session)) continue
      try {
        await scanDetail(sessionKey, false)
      } catch (error) {
        if (!(error instanceof SourcePathError)) throw error
        onError(error)
      }
    }

    for (const summary of await discoverTraceArchiveSessionsAsync(userDataDir)) {
      if (!workspaces.has(summary.cwd) || !sink.handle.db.open) continue
      const { providerId: provider, sessionId: nativeSessionId, cwd, runtimeProvider } = summary
      // Rotom requires a managed binding. Pi archive summaries lack a profile, so even a
      // historical binding (including a migration to Rotom) rules out creating a new owner.
      if (provider === 'rotom') continue
      if (provider === 'pi' && sink.handle.db.prepare(
        "SELECT 1 FROM orch_binding WHERE provider = 'pi' AND cwd = ? AND native_id = ? LIMIT 1"
      ).get(cwd, nativeSessionId)) continue
      let sessionKey: string
      try {
        sessionKey = getKey(provider, cwd, nativeSessionId)
      } catch (error) {
        if (!isAmbiguousBinding(error)) throw error
        onError(error)
        continue
      }
      if (sink.getSession(sessionKey)) continue
      publish({
        sessionKey, provider, cwd,
        catalog: { nativeSessionId, projectCwd: null, preview: summary.prompt.slice(0, 200), runtimeProvider }
      }, summary.ts)
    }
  }

  return { scanCatalog, scanDetail, onError }
}

export function createDaemonCatalogScans(
  sink: EventSink,
  userDataDir: string,
  workspace: Pick<ReturnType<typeof createWorkspaceRuntime>, 'homeDir' | 'remoteProjectRoots'>,
  store: () => ReturnType<typeof createAppSessionStore>,
  onChanged: () => void,
  log: (line: string) => void
): CatalogSubscriptionScans {
  return new CatalogSubscriptionScans(createCatalogScanWork({
    sink,
    userDataDir,
    homeDir: workspace.homeDir,
    workspaces: workspace.remoteProjectRoots,
    isActive: (session) => session.activeRunId !== null,
    onDiscovered: ({ provider, cwd, catalog }) => {
      if (!catalog?.nativeSessionId || !catalog.runtimeProvider ||
          !isSessionProviderId(provider) || provider === 'legacy_unknown') return
      const externalSessionId = catalog.nativeSessionId
      // A row that already owns this native session is enough, whichever Agent profile it names.
      if (!store().load().some((row) => row.providerId === provider && row.cwd === cwd &&
          row.externalSessionId === externalSessionId)) {
        // This catalog is still the source served by the existing history readers.
        store().record({
          providerId: provider,
          runtimeProvider: catalog.runtimeProvider,
          cwd,
          externalSessionId,
          prompt: catalog.preview ?? ''
        })
      }
      onChanged()
    },
    log
  }))
}
