import { createHash } from 'node:crypto'
import type { ActiveRun, TraceEvent } from '../../shared/trace'
import type { Conversation, ConversationBinding } from '../../shared/conversation'
import { conversationAttentionKey } from '../../shared/session-attention'
import type { RunRegistry } from '../run-registry'
import type { RunControl } from './run-control'
import type { ConversationStore } from '../conversation-store'
import type { PiNativeTurnHost, PiNativeTurnResult } from '../providers/pi-native-turn'
import { appendCoalescedTrace } from '../live-trace'
import { appendUsage } from '../usage-jsonl'
import { archiveTraceTurn } from './archive'
import { storageUserDataDir } from '../storage-paths'
import { nativeAssistantItemsFromTrace } from '../conversation-history-source'
import type { ProviderId } from '../../shared/provider'
import { backgroundWorkByRun, backgroundWorkForRun, type BackgroundWork } from '../../shared/background-work'
import { persistPiTaskStatus } from '../pi-task-status-store'
import type { RuntimeProvider } from '../../shared/runtime'

export interface NativeContinuationDeps {
  runs: RunRegistry<ActiveRun, RunControl>
  publishTrace: (event: TraceEvent) => void
  conversationStore: () => ConversationStore
  nextRunSequence: () => number
  mirrorSessionTranscript: (providerId: ProviderId, cwd: string | undefined, sessionId: string | undefined) => Promise<void>
  renderer: { send(channel: string, payload: unknown): void }
}

const digest = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

export function createNativeContinuationHost(deps: NativeContinuationDeps): PiNativeTurnHost {
  let finalizeTail: Promise<void> = Promise.resolve()
  return {
    start(meta, abort) {
      const providerId = meta.providerId ?? 'pi'
      const runId = `native-${Date.now().toString(36)}-${deps.nextRunSequence()}`
      const runState: ActiveRun = {
        runId,
        providerId,
        agentProfileId: meta.profileId,
        cwd: meta.cwd,
        externalSessionId: meta.sessionId,
        userText: '',
        items: [],
        done: false
      }
      let finalized = false
      let usageRecorded = false
      let conversation: Conversation | undefined
      let binding: ConversationBinding | undefined
      let setup: Promise<void> | undefined
      const ready = (): Promise<void> => setup ??= (async () => {
        const found = await findConversation(deps.conversationStore(), meta, providerId)
        if (!found) return
        conversation = found.conversation
        binding = found.binding
        runState.conversationId = conversation.id
        runState.attentionKey = conversationAttentionKey(conversation.id)
      })()
      let finishRun: (result: PiNativeTurnResult) => void = () => undefined
      const settled = new Promise<void>((resolve) => {
        finishRun = (result) => {
          if (finalized) return
          finalized = true
          void finalize(result).finally(resolve)
        }
      })
      const control: RunControl = {
        runId,
        providerId,
        interrupt: abort,
        forceKill: abort,
        stopBackgroundTask: async () => ({ status: 'unavailable', message: '原生续跑没有独立可停止的任务。' }),
        steer: async () => ({ status: 'unavailable', message: '原生续跑不接受 steer。' }),
        forceKillScope: () => 'run_scoped',
        exclusiveKillAvailable: () => false,
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        resume: meta.sessionId,
        getExternalSessionId: () => meta.sessionId,
        getProviderTurnId: () => undefined,
        canonicalLifecycle: true,
        runtimeProvider: 'pi_rpc' as RuntimeProvider,
        runState,
        adoptSession: () => undefined,
        cleanupProvisional: () => undefined,
        finalizeTurnDiff: async () => undefined,
        cancelTurnDiff: async () => undefined,
        settled
      }
      runState.providerSettled = false
      deps.runs.register(runState, control, { focus: false })
      void ready()
      return {
        runId,
        emit(event) {
          const decorated = { ...event, providerId, runtimeProvider: 'pi_rpc' as const }
          if (decorated.backgroundWork) decorated.backgroundWork = backgroundWorkForRun(decorated.backgroundWork, runId)
          appendCoalescedTrace(runState.items, decorated)
          deps.publishTrace(decorated)
          if (!usageRecorded && decorated.kind === 'harness' && decorated.stage === 'result') {
            usageRecorded = true
            appendUsage(
              storageUserDataDir(),
              {
                providerId, agentProfileId: meta.profileId, runtimeProvider: 'pi_rpc',
                cwd: meta.cwd, externalSessionId: meta.sessionId, runId, source: decorated.usageSource
              },
              decorated
            )
          }
        },
        background(work: BackgroundWork) {
          if (work.tasks.length > 0 && meta.cwd) {
            void persistPiTaskStatus({
              userDataDir: storageUserDataDir(), providerId, agentProfileId: meta.profileId,
              cwd: meta.cwd, sessionId: work.sessionId ?? meta.sessionId
            }, work).catch(() => undefined)
          }
          void ready().then(() => {
            for (const entry of backgroundWorkByRun(work)) {
              if (entry.work.tasks.length === 0) continue
              deps.renderer.send('agent:backgroundWork', {
                runId: entry.runId,
                work: conversation ? { ...entry.work, conversationId: conversation.id } : entry.work
              })
            }
          })
        },
        finish: finishRun
      }

      async function finalize(result: PiNativeTurnResult): Promise<void> {
        await ready()
        const status = result.status === 'completed' ? 'completed' : result.status === 'interrupted' ? 'interrupted' : 'failed'
        const nativeSessionId = result.externalSessionId ?? meta.sessionId
        const previous = finalizeTail
        let release!: () => void
        finalizeTail = new Promise<void>((resolve) => { release = resolve })
        await previous
        try {
          try {
            // Remote sessions have no local conversation binding. Their history is read
            // from the trace archive and Pi's native transcript, so archive every native
            // continuation before deciding whether a conversation turn can be written.
            await archiveTraceTurn({
              agentProfileId: meta.profileId,
              providerId,
              runtimeProvider: 'pi_rpc',
              cwd: meta.cwd,
              sessionId: nativeSessionId,
              runId,
              userText: '',
              items: runState.items,
              done: true,
              status
            })
            conversation = undefined
            binding = undefined
            runState.conversationId = undefined
            runState.attentionKey = undefined
            const found = await findConversation(deps.conversationStore(), meta, providerId)
            if (found) {
              conversation = found.conversation
              binding = found.binding
              runState.conversationId = conversation.id
              runState.attentionKey = conversationAttentionKey(conversation.id)
            }
            if (conversation && binding) {
              const deliverBackground = (work: BackgroundWork): void => {
                for (const turn of conversation!.turns) {
                  if (turn.origin !== 'dispatch') continue
                  const projected = backgroundWorkForRun(work, turn.runId)
                  if (projected.tasks.length > 0) {
                    deps.renderer.send('agent:backgroundWork', {
                      runId: turn.runId,
                      work: { ...projected, conversationId: conversation!.id }
                    })
                  }
                }
              }
              const convergeBackground = async (attempt: number): Promise<void> => {
                const work = await result.backgroundWork?.()
                if (!work) return
                deliverBackground(work)
                if (work.phase === 'waiting' && attempt < 5) setTimeout(() => void convergeBackground(attempt + 1), 1_000).unref?.()
              }
              // Projection may need the just-written archive for externalized text bodies.
              const refs = await nativeAssistantItemsFromTrace({
                userData: storageUserDataDir(),
                conversation: { cwd: conversation.cwd },
                runId,
                items: runState.items
              })
              await deps.conversationStore().begin(conversation.id, {
                expectedRevision: conversation.revision,
                commandId: `native:${runId}`,
                runId,
                target: {
                  providerId: binding.providerId,
                  agentProfileId: binding.agentProfileId,
                  continuationKey: binding.continuationKey
                },
                payloadHash: digest(`native\0${runId}`),
                items: refs,
                selectedItems: []
              })
              conversation = await deps.conversationStore().settle(conversation.id, runId, {
                status: 'accepted',
                nativeSessionId,
                outcome: status === 'completed' ? 'completed' : status,
                nativeItems: refs
              }, refs, { sessionId: nativeSessionId })
              void convergeBackground(0)
            }
          } catch (error) {
          runState.error = String((error as Error).message ?? error)
          runState.errorHint = '原生续跑已结束，但归档或历史写入失败。'
          }
        } finally {
          release()
        }
        deps.renderer.send('agent:dataUpdated', conversation
          ? { kind: 'conversation_changed', conversationId: conversation.id }
          : { kind: 'turn_recorded', runId })
        deps.renderer.send('agent:turnDone', {
          runId,
          ...(conversation ? { sessionId: conversation.id } : {}),
          ...(nativeSessionId ? { externalSessionId: nativeSessionId } : {}),
          providerId,
          agentProfileId: meta.profileId,
          stopped: status === 'interrupted'
        })
        runState.done = true
        runState.providerSettled = true
        runState.localFinalizing = false
        deps.runs.notifyChanged()
        if (conversation) void deps.mirrorSessionTranscript(providerId, meta.cwd, nativeSessionId)
        deps.runs.remove(runId)
      }
    }
  }
}

async function findConversation(store: ConversationStore, meta: {
  profileId: string
  cwd: string | undefined
  sessionId: string
}, providerId: ProviderId): Promise<{ conversation: Conversation; binding: ConversationBinding } | undefined> {
  const all = await store.loadOwnership()
  for (const conversation of all.values()) {
    if (conversation.cwd !== meta.cwd) continue
    const binding = conversation.bindings.find((candidate) =>
      candidate.providerId === providerId && candidate.agentProfileId === meta.profileId &&
      candidate.nativeSessionId === meta.sessionId && !candidate.retiredReason)
    if (binding) return { conversation, binding }
  }
  return undefined
}
