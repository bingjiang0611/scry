import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProviderContext } from '@shared/provider'
import type { ConversationSummary } from '@shared/conversation-api'
import type { SideChatInitialTarget } from '@shared/conversation'
import { providerIdForAgentId, type AgentModelRef, type AgentPermissionMode, type AgentRunControlCatalog,
  type AgentRunControls } from '@shared/runtime'
import type { Turn } from '../format'
import type { WorkspaceFileTarget } from '../workspace-links'
import type { ConversationHostChatProps } from '../conversation-chat-props'
import { SIDE_CHAT_COPY } from '../constants/side-chat-copy'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { registeredPiProfileIdOf } from '../conversation-handoff'
import { rotomAgentProfileIdOf } from '../rotom-provider'
import { createRunControlCatalogReader } from '../side-chat-catalog'
import { readSideChatPreferences, writeSideChatPreference, type SideChatPreferences } from '../side-chat-preferences'
import { readSideChatViewPosition, rememberSideChatViewPosition, sideChatViewPosition } from '../side-chat-view-state'
import { useChatNavigation } from './useChatNavigation'
import { useDiffInspector } from './useDiffInspector'
import type { DiffReviewSelection } from './useDiffReviewSelection'
import { contextKey, fallbackRunControlCatalog, readRunControlCatalogCache, runControlRoutingBoundsReason } from './integration-model'
import { focusComposerWhenReady } from '../composer-focus'

type ChatProps = ConversationHostChatProps
type Availability = 'available' | 'unavailable' | 'reading'
type CatalogView = { key?: string; data: AgentRunControlCatalog } & (
  | { status: 'unread' | 'reading' | 'ready' }
  | { status: 'refused'; reason: string }
)

function initialCatalog(key: string | undefined, permissionMode: AgentPermissionMode): CatalogView {
  const cached = key ? readRunControlCatalogCache().get(key)?.data : undefined
  return cached ? { key, status: 'ready', data: cached }
    : { key, status: 'unread', data: fallbackRunControlCatalog(permissionMode) }
}

function sameAgentProfile(agentId: string, target: SideChatInitialTarget,
  agents: readonly { id: string; agentProfileId?: string }[]): boolean {
  const targetAgentId = target.agentProfileId ?? target.providerId
  if (agentId === targetAgentId) return true
  const providerId = providerIdForAgentId(agentId)
  if (!providerId || providerId !== providerIdForAgentId(targetAgentId)) return false
  if (providerId === 'rotom') {
    return rotomAgentProfileIdOf(agentId) === rotomAgentProfileIdOf(targetAgentId)
  }
  if (providerId === 'pi') {
    const piProfileId = (id: string): string => registeredPiProfileIdOf(id, agents) ?? id
    return piProfileId(agentId) === piProfileId(targetAgentId)
  }
  return false
}

/**
 * Provider context of one agent id; an unknown id has no context instead of a guessed one.
 *
 * A control read must name the launcher this child runs. The registered profile reported
 * for that exact agent is preferred; a historical built-in id names the same detected
 * launcher, so main still resolves it when nothing is registered (sending stays blocked).
 */
export function providerContextOf(agentId: string, cwd: string,
  agents: readonly { id: string; agentProfileId?: string }[]): ProviderContext | undefined {
  const providerId = providerIdForAgentId(agentId)
  if (!providerId) return undefined
  if (providerId === 'rotom') {
    const agent = agents.find(candidate => candidate.id === agentId)
    return { providerId, agentProfileId: rotomAgentProfileIdOf(agent ?? agentId), cwd }
  }
  if (providerId !== 'pi') return { providerId, cwd }
  return { providerId, agentProfileId: registeredPiProfileIdOf(agentId, agents) ?? agentId, cwd }
}

/**
 * The Provider this child was asked to run, never a substitute for it.
 *
 * A side chat records the Provider/Profile requested at creation and the user's own
 * last explicit choice. If that one is missing right now the child stays on it and
 * blocks sending: switching to whatever happens to be installed would silently change
 * Provider and could carry `full_access` or a model id to a different runtime.
 */
function resolveAgentId(agentId: string, agents: readonly { id: string; agentProfileId?: string }[]):
  { agentId: string; availability: Availability } {
  if (!agentId) return { agentId, availability: 'unavailable' }
  if (agents.length === 0) return { agentId, availability: 'reading' }
  const exact = agents.find(agent => agent.id === agentId)
  if (exact) return { agentId: exact.id, availability: 'available' }
  // A new Rotom target records `rotom:default` as its Profile; an inventory launcher may
  // still expose the bare Provider id. Only the same default Profile matches that launcher.
  const profileId = rotomAgentProfileIdOf(agentId)
  if (profileId) {
    const provider = agents.find(agent => rotomAgentProfileIdOf(agent) === profileId)
    if (provider) return { agentId: provider.id, availability: 'available' }
  }
  return { agentId, availability: 'unavailable' }
}

export function requestedAgentId({
  conversation, saved, agents
}: {
  conversation: ConversationSummary
  saved?: SideChatPreferences
  agents: readonly { id: string; agentProfileId?: string }[]
}): { agentId: string; availability: Availability } {
  const target = conversation.sideChat?.initialTarget
  const agentId = saved?.agentId ?? target?.agentProfileId ?? target?.providerId ?? ''
  return resolveAgentId(agentId, agents)
}

/**
 * Instance-owned controller for one side chat.
 *
 * The child gets its own refs, selection, navigation, errors, attachments and diff
 * evidence. Nothing here writes another surface's state: sharing is limited to the
 * readonly agent list, the cached capability catalogs and an explicit `onOpenFile`.
 * Mounting a side chat starts no Provider query; a capability read happens only when
 * the user opens or changes a runtime control, and the send still revalidates model,
 * auth and trust in main.
 */
export function useSideChatInstance({ conversation, agents, onOpenFile, renderLocationPicker, autoFocusComposer }: {
  conversation: ConversationSummary
  agents: ChatProps['agents']
  onOpenFile?: (target: WorkspaceFileTarget) => void
  /** Readonly shared-workspace label replaces the folder picker; the workspace is fixed. */
  renderLocationPicker?: ChatProps['renderLocationPicker']
  /**
   * Focus the composer when this view first appears because the user just created it.
   * A tab switch does not ask for it, so keyboard tab navigation keeps its own focus.
   */
  autoFocusComposer?: boolean
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const frozenTarget = conversation.sideChat?.initialTarget
  const saved = useMemo(() => readSideChatPreferences().get(conversation.id), [conversation.id])
  const requested = useMemo(() => requestedAgentId({ conversation, saved, agents }),
    [conversation, saved, agents])
  const [pickedAgentId, setPickedAgentId] = useState<string | null>(null)
  const selection = useMemo(() => pickedAgentId === null ? requested : resolveAgentId(pickedAgentId, agents),
    [pickedAgentId, requested, agents])
  const selectedAgentId = selection.agentId
  const availability = selection.availability
  const legacyTargetSeed = frozenTarget !== undefined &&
    (saved === undefined ||
      (!saved.model && !saved.effort && !saved.explicitControls &&
        sameAgentProfile(saved.agentId, frozenTarget, agents)))
  const seededModel = saved?.model ?? (legacyTargetSeed ? frozenTarget?.model : undefined)
  const seededEffort = saved?.effort ?? (legacyTargetSeed ? frozenTarget?.effort : undefined)
  const seedRunControls: AgentRunControls = {
    ...(seededModel ? { model: seededModel } : {}),
    ...(seededEffort ? { effort: seededEffort } : {}),
    permissionMode: saved?.permissionMode ?? frozenTarget?.permissionMode ?? 'default'
  }
  const [runControlsState, setRunControls] = useState<AgentRunControls>(() => seedRunControls)
  const controlsTouched = useRef(false)
  const runControls = controlsTouched.current ? runControlsState : seedRunControls
  const byAgent = useRef(new Map<string, AgentRunControls>())
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string>()
  const [turns, setTurns] = useState<Turn[]>([])
  const newestWindow = useRef(true)
  const [diffSelection, setDiffSelection] = useState<DiffReviewSelection | null>(null)
  // A launcher alias can resolve to a different registered profile when inventory arrives.
  // A previous profile's options and read errors are never evidence for that new context.
  const context = providerContextOf(selectedAgentId, conversation.cwd, agents)
  const key = context && contextKey(context)
  const [lastCatalog, setCatalog] = useState<CatalogView>(() => initialCatalog(key, runControls.permissionMode))
  const catalog = useMemo(() => lastCatalog.key === key ? lastCatalog : initialCatalog(key, runControls.permissionMode),
    [key, lastCatalog, runControls.permissionMode])
  const mounted = useRef(true)
  const lastPosition = useRef(readSideChatViewPosition(conversation.id))
  const catalogReader = useRef<ReturnType<typeof createRunControlCatalogReader>>()
  if (!catalogReader.current) {
    const reader = createRunControlCatalogReader({
      read: async context => {
        const readControls = window.scry.runControls
        if (typeof readControls !== 'function') throw new Error(SIDE_CHAT_COPY.catalogUnavailable)
        return readControls(context)
      },
      settle: ({ key, result }) => {
        if (!mounted.current) return
        if (result.status === 'ready') {
          setCatalog({ key, status: 'ready', data: result.data })
        } else {
          setCatalog(previous => ({
            key, status: 'refused', reason: result.reason || SIDE_CHAT_COPY.catalogUnavailable,
            data: previous.key === key ? previous.data : fallbackRunControlCatalog('default')
          }))
        }
      }
    })
    if (catalog.status === 'ready' && key) reader.markLoaded(key)
    catalogReader.current = reader
  }
  /**
   * Remembered position of this child, read once at mount.
   *
   * The value goes to the conversation view so the restore happens in the commit that
   * first shows authoritative turns, instead of a frame that runs before the page exists.
   */
  const [initialViewPosition] = useState(() => readSideChatViewPosition(conversation.id))
  const applyProjection = useCallback((projection: { turns: Turn[]; atNewest: boolean }): void => {
    newestWindow.current = projection.atNewest
    setTurns(projection.turns)
  }, [])
  useEffect(() => {
    mounted.current = true
    const reader = catalogReader.current
    if (autoFocusComposer) {
      // Only a fresh creation moves focus here; switching tabs leaves focus on the tab. The
      // composer renders once the child's page arrives, which may be frames after mount.
      const cancelFocus = focusComposerWhenReady(textareaRef, document.activeElement)
      return () => {
        mounted.current = false
        cancelFocus()
        reader?.cancel()
      }
    }
    return () => {
      mounted.current = false
      reader?.cancel()
    }
  }, [conversation.id])
  useEffect(() => {
    // Persist while the DOM node is alive. React detaches refs before effect cleanup, so
    // reading the element there would save nothing; the last observed position is kept.
    const element = scrollRef.current
    if (!element) return
    let frame = 0
    const save = (): void => {
      frame = 0
      // Virtualized rows are measured before their real heights exist, so a long transcript
      // can briefly report no overflow at all. That is a collapsed measurement, not a reader
      // at the bottom, and recording it would replace a real anchor with a degenerate one.
      if (element.scrollHeight <= element.clientHeight + 8 && element.querySelectorAll('[data-run-id]').length > 4) return
      lastPosition.current = sideChatViewPosition(element, newestWindow.current)
      rememberSideChatViewPosition(conversation.id, lastPosition.current)
    }
    const onScroll = (): void => { if (!frame) frame = requestAnimationFrame(save) }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      element.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
      if (lastPosition.current) rememberSideChatViewPosition(conversation.id, lastPosition.current)
    }
  }, [conversation.id])

  const persist = useCallback((agentId: string, controls: AgentRunControls): void => {
    const value: SideChatPreferences = {
      agentId,
      ...(controls.model ? { model: { ...controls.model } } : {}),
      ...(controls.effort ? { effort: controls.effort } : {}),
      permissionMode: controls.permissionMode,
      explicitControls: true
    }
    writeSideChatPreference(conversation.id, value)
  }, [conversation.id])
  /**
   * One coalesced read for the current Provider context, started only by an explicit
   * picker open or control change. An unavailable Provider has no context to read.
   */
  const requestCatalog = useCallback((): void => {
    // A coalesced or already-loaded request reports nothing back, so the loading state
    // follows the answer instead of a dropped request.
    if (!context || !catalogReader.current?.request(context)) return
    if (catalog.status !== 'refused') setCatalog({ ...catalog, status: 'reading' })
  }, [context, catalog])

  const selectAgent = useCallback((agentId: string): void => {
    if (agentId === selectedAgentId) return
    byAgent.current.set(selectedAgentId, runControls)
    const restored = byAgent.current.get(agentId) ?? { permissionMode: 'default' as const }
    setPickedAgentId(agentId)
    controlsTouched.current = true
    setRunControls(restored)
    persist(agentId, restored)
    // Never keep the previous Provider's catalog on screen while the new one is read.
    const nextContext = providerContextOf(agentId, conversation.cwd, agents)
    if (!nextContext || !catalogReader.current?.request(nextContext)) return
    setCatalog({ ...initialCatalog(contextKey(nextContext), restored.permissionMode), status: 'reading' })
  }, [agents, conversation.cwd, persist, runControls, selectedAgentId])
  const changeControls = useCallback((change: (current: AgentRunControls) => AgentRunControls): void => {
    const next = change(runControls)
    controlsTouched.current = true
    setRunControls(next)
    persist(selectedAgentId, next)
  }, [persist, runControls, selectedAgentId])
  const setRunModel = useCallback((model?: AgentModelRef): void => {
    changeControls(current => ({ ...current, model }))
  }, [changeControls])
  const setRunEffort = useCallback((effort?: string): void => {
    changeControls(current => ({ ...current, effort }))
  }, [changeControls])
  const setPermissionMode = useCallback((mode: AgentPermissionMode): void => {
    changeControls(current => ({ ...current, permissionMode: mode }))
  }, [changeControls])
  const refuseWorkspaceChange = useCallback((): void => { setNotice(SIDE_CHAT_COPY.workspaceFixed) }, [])

  /**
   * A historical Pi id (the label the picker shows, e.g. `pi:rotom`) is not a registered
   * Agent Profile, so this child cannot send yet. It stays usable: picking a registered
   * profile in the Agent menu is the only way out, and no other launcher is substituted.
   */
  const unavailablePiProfile = availability !== 'reading' && providerIdForAgentId(selectedAgentId) === 'pi' &&
    !registeredPiProfileIdOf(selectedAgentId, agents)
    ? CONVERSATION_COPY.piProfileNotRegistered(
      agents.find(agent => agent.id === selectedAgentId)?.name ?? (selectedAgentId || SIDE_CHAT_COPY.providerUnknown))
    : undefined
  const blockedReason = unavailablePiProfile ?? (availability === 'available'
    ? runControlRoutingBoundsReason(runControls) ?? undefined
    : availability === 'reading' ? SIDE_CHAT_COPY.providerReading
      : SIDE_CHAT_COPY.providerUnavailable(selectedAgentId || SIDE_CHAT_COPY.providerUnknown))

  const navigation = useChatNavigation(scrollRef, true, turns.length, conversation.id)
  const diff = useDiffInspector({
    cwd: conversation.cwd, summaryCwd: conversation.cwd, summary: null, summaryRefreshing: false,
    turns, selection: diffSelection, select: setDiffSelection, enabled: false, refreshKey: 0
  })
  const chatProps: ChatProps = {
    selectedId: selectedTurnId,
    scrollRef,
    textareaRef,
    recent: [],
    agents,
    selectedAgentId,
    runControls,
    runControlCatalog: catalog.data,
    runControlsLoading: catalog.status === 'reading',
    runControlsReason: catalog.status === 'refused' ? catalog.reason
      : catalog.status === 'reading' ? SIDE_CHAT_COPY.catalogReading
        : catalog.status === 'unread' ? SIDE_CHAT_COPY.catalogNotRead : null,
    // The workspace is fixed by the frozen source, so the picker is replaced by a
    // readonly label; these only ever report why, never silently do nothing.
    onChooseFolder: refuseWorkspaceChange,
    onPickRecent: refuseWorkspaceChange,
    onRemoveRecent: refuseWorkspaceChange,
    renderLocationPicker,
    // This instance never opens a slash menu and never queues while busy, so these
    // handlers are unreachable; the body closes the menu and passes an empty queue.
    onRetrySlash: () => {},
    onPickSlash: () => {},
    onSlashSel: () => {},
    onHideSlash: () => {},
    slashSel: 0,
    onRemoveQueuedPrompt: () => {},
    onSelectAgent: selectAgent,
    onRunModel: setRunModel,
    onRunEffort: setRunEffort,
    onPermissionMode: setPermissionMode,
    onOpenRunControls: requestCatalog,
    onSelect: event => setSelectedTurnId(event.id),
    onOpenDiff: (turn, _snapshot, path) =>
      setDiffSelection({ scope: 'turn', runId: turn.runId, ...(path ? { initialPath: path } : {}) }),
    onOpenFile,
    focusedTurnRunId: navigation.focusedTurnRunId,
    scrollNavigation: navigation,
    agentScopeLabel: SIDE_CHAT_COPY.providerControls,
    ...(blockedReason ? { sendBlockedReason: blockedReason } : {})
  }

  return {
    chatProps, turns, applyProjection, notice, blockedReason, initialViewPosition,
    diff, diffSelection, closeDiff: () => setDiffSelection(null)
  }
}
