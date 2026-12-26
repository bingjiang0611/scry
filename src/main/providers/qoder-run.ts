import { watchSettledQoderBackground } from './qoder-background-wake'
import { qoderSteerCapability, steerQoderRun } from './qoder-steer'
import { stopQoderBackgroundTask } from './qoder-background-work'
import { randomUUID } from 'node:crypto'
import {
  getSessionMessages,
  query,
  type Daemon,
  type McpServerStatus,
  type Query,
  type SDKUserMessage
} from '@qoder-ai/qoder-agent-sdk'
import { qoderDaemonStartError, startQoderDaemon } from './qoder-daemon'
import { probeQoderAuthAccess, qoderAuthAccessError, qoderAuthAccessHint } from './qoder-auth-access'
import { AgentRuntimeError } from '../run-outcome'
import type { NormalizeCtx } from '../normalize-core'
import { QoderCreditCollector } from '../../shared/credit-usage'
import { QoderBackgroundMonitor } from './qoder-background-work'
import { normalizeQoderMessage, QoderBackgroundTasks } from './qoder-messages'
import { HistoricalInput } from './historical-input'
import {
  qoderContextTokensFromUsage,
  qoderLiveContext,
  qoderTrace,
  type QoderContextEvidence
} from './qoder-evidence'
import { qoderProviderTurnId, type QoderHookFallbackState } from './qoder-hooks'
import { livePrompt, QoderStderrTail, qoderDaemonOptions, qoderExecutable, qoderMcpLaunch, qoderOptions, type QoderMcpLaunch } from './qoder-launch'
import { expandQoderProjectCommand, projectCommandMatch } from './qoder-commands'
import { qoderMcpSnapshot } from './qoder-mcp'
import { qoderCanUseTool } from './qoder-run-permissions'
import { permissionAllowEntries } from './session-permission-rules'
import { settleQoderTurn } from './qoder-turn-settlement'
import { createQoderAgentTracker } from './qoder-agent-tracker'
import type { QoderSessionLease, QoderSessionPool, QoderSessionTurnSlot } from './qoder-session-pool'
import { createQoderTurnSlot, qoderSessionKey, type QoderTurnBindings } from './qoder-session-identity'
import type { QoderTurnChannel } from './qoder-session'
import { newId } from './qoder-shared'
import { recordRunStage } from '../run-stage-timing'
import { qoderContinuationKey } from './host-continuation-identity'
import type { ProviderRunHandle, ProviderRunRequest, ProviderRunResult } from './types'

export interface QoderRunDependencies {
  homeDir: string
  hookFallback: QoderHookFallbackState
  /**
   * C1: when the host supplies a pool, one CLI session serves the conversation instead of one
   * process per turn. Without it every turn keeps its own process, as before.
   */
  qoderSessions?: QoderSessionPool
}

export function runQoder(request: ProviderRunRequest, deps: QoderRunDependencies): ProviderRunHandle {
  const history = new HistoricalInput(request)
  const submittedUserUuid = randomUUID()
  const controller = new AbortController()
  let stopped = false
  let externalSessionId = request.resume
  let providerTurnId: string | undefined
  let forkTurnId: string | undefined
  let providerTurnIdAmbiguous = false
  let providerStatus: 'completed' | 'failed' = 'completed'
  const observeProviderTurnId = (value: string | undefined): void => {
    if (!value || providerTurnIdAmbiguous) return
    if (!providerTurnId) providerTurnId = value
    else if (providerTurnId !== value) providerTurnIdAmbiguous = true
  }
  const currentProviderTurnId = (): string | undefined => providerTurnIdAmbiguous ? undefined : providerTurnId
  let q: Query | undefined
  let turnSlot: QoderSessionTurnSlot = { current: undefined }
  let streamSettled = false
  let rejectUnexpectedExit: (error: Error) => void = () => {}
  const unexpectedExit = new Promise<never>((_resolve, reject) => {
    rejectUnexpectedExit = reject
  })
  let providerFailureSeen = false
  const stderrTail = new QoderStderrTail()
  let streamedText = ''
  let releaseProviderPrompt = (): void => {}
  const credits = new QoderCreditCollector()
  const backgroundTasks = new QoderBackgroundTasks()
  const agents = createQoderAgentTracker({
    runId: request.runId, tasks: backgroundTasks, emit: (event) => request.emit(event)
  })
  // Per-task stop was a verified wire for CLI 1.1.45 only; SDK 1.0.62 has no public
  // transport to carry it, so the capability stays unavailable instead of guessed.
  let liveLease: QoderSessionLease | undefined
  // Only a turn that settled with a child creates a watcher, so its presence is the flag.
  let stopBackgroundWatch: (() => void) | undefined
  // Registered before the turn ends: a fast child reports immediately afterwards.
  const watchSettledBackground = (session: QoderSessionLease): void => {
    const taskIds = backgroundTasks.pendingTaskIds
    stopBackgroundWatch = watchSettledQoderBackground({
      session, tasks: backgroundTasks, taskIds, cwd: request.cwd,
      onWake: (wake) => {
        // G5: the report arrived, so this session no longer owes those tasks.
        session.noteBackgroundTasks([])
        request.onBackgroundWake?.(wake)
      }
    })
    // G5: the watcher lives in the kept process; if the process is released, the wake cannot come.
    session.noteBackgroundTasks(taskIds)
  }
  const backgroundMonitor = new QoderBackgroundMonitor(backgroundTasks, () => false, (backgroundWork) => {
    request.emit({
      id: newId(), runId: request.runId, ts: new Date().toISOString(), kind: 'harness',
      stage: 'runtime:background_work', backgroundWork,
      runtimeMetadata: { source: 'qoder_background_observation' }
    })
  })
  const waitForUser = async <T>(action: () => Promise<T>): Promise<T> => {
    backgroundMonitor.pause()
    try { return await action() } finally { backgroundMonitor.resume() }
  }
  const hasPendingBackgroundWork = (): boolean => agents.hasPending() || backgroundTasks.pending
  const ctx: NormalizeCtx = {
    runId: request.runId,
    cwd: request.cwd,
    newId,
    now: () => new Date().toISOString(),
    contextTokensFromUsage: qoderContextTokensFromUsage
  }
  // Owns the private MCP config file for this launch; removed when the run settles unless adopted by the session.
  let mcpLaunch: QoderMcpLaunch | undefined
  let mcpOwnedBySession = false
  const promise: Promise<ProviderRunResult> = (async (): Promise<ProviderRunResult> => {
    if (request.expectedContinuationKey) {
      // Settings can change between the consumer's decision and the dispatch, so the
      // identity is re-derived here from the same inputs the adapter reports.
      const actual = await qoderContinuationKey(
        { providerId: 'qoder', cwd: request.cwd, agentProfileId: request.agentProfileId },
        deps.homeDir,
        qoderExecutable()
      )
      // No CLI process exists yet, so a refusal keeps the receipt at `not_sent`.
      if (actual !== request.expectedContinuationKey) throw new Error('Qoder 接续身份已变化，输入未投递')
    }
    if (stopped) {
      return { externalSessionId: request.resume, providerTurnId: undefined, forkTurnId: undefined,
        stopped: true, status: 'interrupted', mcp: undefined }
    }
    const authAccess = probeQoderAuthAccess({ homeDir: deps.homeDir, cwd: request.cwd })
    if (authAccess.status === 'denied') {
      throw new AgentRuntimeError(qoderAuthAccessError(authAccess), {
        provider: 'qoder_cli',
        stage: 'runtime',
        cwd: request.cwd,
        nextAction: qoderAuthAccessHint(authAccess)
      })
    }
    const forkBaseline = new Set<string>()
    if (request.resume) {
      try {
        for (const message of await getSessionMessages(request.resume, { dir: request.cwd, includeSystemMessages: true })) {
          if (message.uuid) forkBaseline.add(message.uuid)
        }
      } catch {
        // Fork identity is optional for this turn; the Provider run itself must remain usable.
      }
    }
    const providerPrompt = request.cwd && projectCommandMatch(request.prompt)
      ? await expandQoderProjectCommand(request.prompt, request.cwd)
      : request.prompt
    const outgoingText = history.text(providerPrompt)
    recordRunStage(request.runId, 'qoderConfigStart')
    // Written before the attempt is recorded: a failed write sends nothing.
    const mcp = qoderMcpLaunch(request.mcpExecution, request.orchestration)
    mcpLaunch = mcp
    recordRunStage(request.runId, 'qoderConfigWritten')
    // R3: everything the SDK keeps from the opening turn must be read through the session's slot, or
    // the second turn's permission questions are answered by the finished first turn. Without a pool
    // the run still owns a slot: one process, one turn, the same indirection.
    const bindings: QoderTurnBindings = {
      canUseTool: request.requestUserInput
        ? qoderCanUseTool(request, waitForUser, () => externalSessionId)
        : undefined,
      // The daemon outlives the turn that opened it, so its failure must reach whichever turn
      // is bound to the session right now instead of the opener's finished promise.
      onDaemonFailure: (error) => {
        // R12: a daemon that lost its CLI cannot serve the next turn either.
        liveLease?.markExited()
        if (q && !stopped && !streamSettled) {
          rejectUnexpectedExit(qoderDaemonStartError(error))
        }
      }
    }
    turnSlot = createQoderTurnSlot(bindings)
    const currentTurn = (): QoderTurnBindings | undefined => turnSlot.current as QoderTurnBindings | undefined
    // One daemon per conversation: its CLI process, MCP and auth belong to this run's
    // session (and, with the pool, outlive a single turn but never another conversation).
    const openQuery = async (promptStream: AsyncIterable<SDKUserMessage>): Promise<Query | undefined> => {
      recordRunStage(request.runId, 'qoderSpawn')
      // The user may have cancelled while this turn waited to start: no process, no prompt.
      if (stopped || controller.signal.aborted) return undefined
      const daemon = await startQoderDaemon(qoderDaemonOptions(stderrTail))
      turnSlot.daemon = daemon
      // Starting a daemon can outlive the cancel; stop it here rather than let it serve nothing.
      if (stopped || controller.signal.aborted) {
        turnSlot.daemon = undefined
        await daemon.stop().catch(() => {})
        return undefined
      }
      daemon.onFailure((error) => {
        const current = turnSlot.current as QoderTurnBindings | undefined
        current?.onDaemonFailure?.(error)
      })
      try {
        return query({
          prompt: promptStream,
          options: {
            ...qoderOptions(
              request.cwd,
              request.resume,
              request.permissionMode,
              mcp.options,
              // A2: the rules the user accepted for this session, re-sent so a recreated process
              // does not ask again.
              permissionAllowEntries(request.sessionPermissionRules?.rules(request.resume) ?? [])
            ),
            daemon,
            ...(request.model && !request.effort ? { model: request.model.id } : {}),
            ...(request.model && request.effort
              ? {
                  resolveModel: () => ({
                    model: request.model!.id,
                    parameters: { reasoningEffort: request.effort }
                  })
                }
              : {}),
            // Always installed: the hook answers with whichever turn is running, so a later turn that
            // asks for user input still reaches the SDK's permission path.
            canUseTool: async (toolName: string, input: Record<string, unknown>, permission: never) => {
              const live = currentTurn()
              if (!live?.canUseTool) throw new Error('Qoder 权限请求没有可用的当前轮次')
              return await live.canUseTool(toolName, input, permission)
            },
            abortController: controller
          } as never
        })
      } catch (error) {
        turnSlot.daemon = undefined
        await daemon.stop().catch(() => {})
        throw error
      }
    }
    let turnChannel: QoderTurnChannel | undefined
    const sessions = deps.qoderSessions
    let lease: QoderSessionLease | undefined
    if (sessions) {
      try {
        lease = await sessions.acquire(qoderSessionKey(request), async (promptStream, _signal, slot) => {
          turnSlot = slot
          const query = await openQuery(promptStream as AsyncIterable<SDKUserMessage>)
          if (!query) throw controller.signal.reason ?? new Error('Qoder 启动已取消')
          mcpOwnedBySession = true
          request.orchestration?.onDispose?.(mcp.dispose)
          return {
            query,
            ...(request.orchestration ? { orchestrationReleaseKey: request.orchestration.releaseKey } : {}),
            dispose: async () => {
              const daemon = turnSlot.daemon as Daemon | undefined
              turnSlot.daemon = undefined
              await daemon?.stop().catch(() => {})
              mcp.dispose()
            }
          }
        })
      } catch (error) {
        // Cancelled while waiting for a busy session: nothing was sent and no process was opened
        // for this turn.
        if (stopped || controller.signal.aborted) {
          releaseProviderPrompt()
          return { externalSessionId, providerTurnId: currentProviderTurnId(), forkTurnId,
            stopped: true, status: 'interrupted', mcp: undefined }
        }
        throw error
      }
    }
    if (stopped || controller.signal.aborted) {
      // Acquired a session but the user cancelled the wait: hand it back untouched.
      await lease?.release()
      releaseProviderPrompt()
      return { externalSessionId, providerTurnId: currentProviderTurnId(), forkTurnId,
        stopped: true, status: 'interrupted', mcp: undefined }
    }
    if (lease) {
      // Waiting for the session and starting its daemon have not sent a prompt yet.
      try {
        history.attempting(outgoingText)
      } catch (error) {
        await lease.release()
        throw error
      }
      liveLease = lease
      turnSlot = lease.turn
      lease.turn.current = bindings
      q = lease.query
      // The session's prompt stream stays open across turns; each turn contributes one user message.
      lease.send({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: outgoingText }] },
        parent_tool_use_id: null,
        // Scry-owned identity for the submitted message: the native transcript must keep it.
        uuid: submittedUserUuid
      }).then(() => recordRunStage(request.runId, 'qoderPromptSent'), () => {})
      // The root result ends the turn, not the session: the channel hands the reader back.
      const turn = lease.beginTurn()
      turnChannel = turn
      releaseProviderPrompt = () => turn.end()
      // C2: the kept session takes mid-turn input, so steer is native here rather than a restart.
      request.emit(qoderSteerCapability(request.runId, lease.key, newId(), new Date().toISOString()))
    } else {
      const prompt = livePrompt(outgoingText, submittedUserUuid, () => {
        history.attempting(outgoingText)
        recordRunStage(request.runId, 'qoderPromptSent')
      })
      releaseProviderPrompt = prompt.release
      q = await openQuery(prompt.stream)
      if (!q) {
        releaseProviderPrompt()
        return { externalSessionId, providerTurnId: currentProviderTurnId(), forkTurnId,
          stopped: true, status: 'interrupted', mcp: undefined }
      }
    }
    let statuses: McpServerStatus[] | undefined
    let terminalError: unknown
    try {
      try {
        await Promise.race([
          (async () => {
            for await (const message of turnChannel ?? q!) {
              const raw = message as unknown as Record<string, unknown>
              request.recordNative?.(typeof raw.type === 'string' ? raw.type : 'unknown', raw)
              credits.observe(raw)
              backgroundTasks.observe(raw)
              observeProviderTurnId(qoderProviderTurnId(raw))
              if (typeof raw.session_id === 'string' && raw.session_id !== externalSessionId) {
                externalSessionId = raw.session_id
                // A resumed run must never accept input into a different native session.
                history.verifySession(raw.session_id)
                request.onExternalSessionId?.(raw.session_id)
                lease?.recordNativeSession(raw.session_id)
              }
              if (raw.type === 'system' && raw.subtype === 'init' && Array.isArray(raw.mcp_servers)) {
                recordRunStage(request.runId, 'qoderInit')
                statuses = (raw.mcp_servers as Array<{ name: string; status: McpServerStatus['status'] }>).map((server) => ({
                  name: server.name,
                  status: server.status
                }))
              }
              if (raw.type === 'result' && (raw.subtype !== 'success' || raw.is_error === true)) {
                providerStatus = 'failed'
              }
              let contextEvidence: QoderContextEvidence | undefined
              if (raw.type === 'result' && !hasPendingBackgroundWork() && typeof q!.getContextUsage === 'function') {
                contextEvidence = await qoderLiveContext(q!)
              }
              for (const rawEvent of normalizeQoderMessage(message, ctx)) {
                const event = qoderTrace(rawEvent, contextEvidence)
                // Qoder flushes queued progress and duplicate terminals at query
                // end. A settled Agent must not reopen in either host state or UI.
                if (event.tool === 'Agent' && event.toolUseId && agents.terminal.has(event.toolUseId) &&
                    (event.stage === 'agent_activity' || event.stage === 'tool_result')) continue
                agents.observe(event)
                if (event.kind === 'harness' && event.stage === 'result' && event.isError) providerFailureSeen = true
                if (event.kind === 'model' && event.stage === 'text_delta') {
                  streamedText += event.text ?? ''
                  request.emit(event)
                } else if (event.kind === 'model' && event.stage === 'text' && streamedText) {
                  const full = event.text ?? ''
                  const remainder = full.startsWith(streamedText) ? full.slice(streamedText.length) : full
                  streamedText = ''
                  if (remainder) request.emit({ ...event, text: remainder })
                } else {
                  request.emit(event)
                }
              }
              backgroundMonitor.observe(raw, hasPendingBackgroundWork())
              if (raw.type !== 'result') continue
              // C3: with a kept session the answer ends the turn; its reader reports the child afterwards.
              if (hasPendingBackgroundWork() && lease) {
                watchSettledBackground(lease)
                releaseProviderPrompt()
                break
              }
              // Without a session nobody can report the child later, so the turn still waits for it.
              if (!hasPendingBackgroundWork()) releaseProviderPrompt()
            }
          })(),
          unexpectedExit
        ])
      } catch (error) {
        if (!providerFailureSeen) terminalError = error
      }
    } finally {
      request.emit({
        id: `credits:${request.runId}`, runId: request.runId, ts: new Date().toISOString(),
        kind: 'harness', stage: 'credit_usage', runtimeProvider: 'qoder_cli',
        creditUsage: credits.evidence()
      })
      streamSettled = true
      // Stop diagnostics/controls now, but converge native log terminals before
      // publishing the final snapshot. Host interruption is not task evidence.
      backgroundMonitor.pause()
      releaseProviderPrompt()
      try {
        if (lease) await lease.release()
        else {
          const daemon = turnSlot.daemon
          turnSlot.daemon = undefined
          try {
            await q.close()
          } finally {
            await daemon?.stop().catch(() => {})
          }
        }
      } catch (error) {
        if (!providerFailureSeen && terminalError == null) terminalError = error
      }
    }
    // The SDK keeps the daemon's process private, so the CLI log can never be attributed to this
    // turn; that fallback stays uninvoked rather than degraded on every run.
    const settlement = await settleQoderTurn({
      request, history, backgroundTasks, backgroundMonitor, activeAgentCalls: agents.active,
      settleUnreportedAgents: agents.settleUnreported, stopped, externalSessionId, forkBaseline,
      backgroundWatched: stopBackgroundWatch !== undefined,
      submittedUserUuid, outgoingText, currentProviderTurnId
    })
    if (settlement.failed) providerStatus = 'failed'
    if (settlement.forkTurnId) forkTurnId = settlement.forkTurnId
    if (terminalError != null) throw stderrTail.attach(terminalError)
    return {
      externalSessionId,
      providerTurnId: currentProviderTurnId(),
      forkTurnId,
      stopped,
      status: stopped ? 'interrupted' : providerStatus,
      mcp: statuses ? qoderMcpSnapshot(statuses) : undefined
    }
    // A session-owned MCP config outlives the turn; unused or per-turn configs are disposed here.
  })().finally(() => { if (!mcpOwnedBySession) mcpLaunch?.dispose() })
  const interrupt = (): void => {
    stopped = true
    backgroundMonitor.pause()
    releaseProviderPrompt()
    controller.abort()
    void q?.interrupt().catch(() => {})
  }
  return {
    promise,
    stopBackgroundTask: (taskId) => stopQoderBackgroundTask({
      tasks: backgroundTasks, taskId, live: !stopped && !streamSettled,
      canStop: false,
      refresh: () => backgroundMonitor.refresh()
    }),
    interrupt,
    steer: async (input) => steerQoderRun(liveLease, input, !streamSettled && !stopped),
    // A daemon is this conversation's own CLI process, never a shared one; no PID is reported
    // because the SDK no longer hands the host a child handle.
    forceKill: () => {
      if (streamSettled) return Promise.resolve()
      const daemon = turnSlot.daemon as Daemon | undefined
      liveLease?.markExited()
      return daemon ? daemon.stop().catch(() => {}) : Promise.resolve()
    },
    forceKillScope: 'run_scoped',
    getExternalSessionId: () => externalSessionId,
    getProviderTurnId: currentProviderTurnId,
    getForkTurnId: () => forkTurnId,
    getInputReceipt: () => history.snapshot()
  }
}
