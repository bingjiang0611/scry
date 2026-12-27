import type { DeleteSessionResult } from '../../shared/provider'
import type { DesktopDirectoryResult, DesktopHostReadResult, RemoteProviderQuery } from '../../shared/desktop-remote'
import type { RemoteIntentRouting, HostControllerDependencies } from './host-controller-types'
import type { WorkspaceAuthorizer } from './remote-run-policy'
import { DesktopAttachmentStore, type DesktopAttachmentReference } from './desktop-attachments'
import { PairingAuthority } from './pairing'
import { RemoteDispatcher } from './remote-dispatcher'
import { RemoteFileDownloads } from './remote-file-download'
import { RemoteGateway, scopedIntentId, type RemoteProjectRef, type RemoteDirectoryListing, type RemoteDirectoryPage, type RemoteDirectoryPageQuery, type RemoteProviderRef, type RemoteCommandCatalog, type RemoteCommandQuery, type RemoteSessionRef, type RemoteSessionPage, type RemoteSessionPageQuery, type RemoteHistoryTurn, type RemoteHistoryQuery, type RemoteHistoryPage, type RemoteHistoryPageQuery, type RemoteHistoryPreview, type RemoteHistoryVersion, type RemoteHistoryTurnsPage, type RemoteHistoryTurnsPageQuery } from './remote-gateway'
import { RemoteInteractionBroker, RemoteInteractionError, type RemoteQuestionAnswerReceipt } from './remote-interaction-broker'
import { RemoteTerminalOwnership } from './remote-terminal-ownership'
import { RunOutputLog, type RunOutputPage } from './run-output-log'
import { SessionLedger, type RunLifecycle } from './session-ledger'
import { answerOwnerRunQuestion, answerRunQuestion, stopRun, type AnswerInput, type RunControlDeps } from './host-controller-run-controls'
import { isRemoteRun, macRun } from './host-controller-runs'
import { chunkAttachment, commitAttachment, readLocalAttachments, releaseIntentAttachments, releaseLocalAttachments, resolveIntentAttachments, startAttachment, type AttachmentDeps } from './host-controller-attachments'
import { createExecution, ledgerEventObserver, recoverDispatchedLedgerRuns } from './host-controller-execution'
import { readDesktop, readDesktopDirectory, readDesktopWorkbench, type DesktopReadDeps } from './host-controller-desktop-reads'
import { catalogSnapshot, type CatalogSnapshotReply } from './host-controller-catalog-snapshot'
import { readToolPanel, type ToolPanelDeps } from './host-controller-tool-panel'
import { runProjectAction, runSessionAction, runSessionDelete, runSessionFork, type SessionActionDeps } from './host-controller-session'
import { MAX_PATH, MAX_PROJECTS } from './remote-gateway-sanitizers'
import type { OrchestrationImmediateDispatchChecks } from './orchestration-seam'
import { assertExpectedLog, resolveIntentCommand, submitIntent, submitReceivedIntent, type SubmitDeps, type SubmitResult } from './host-controller-submit'
import type { AgentQuestionResponse } from '../../shared/runtime'
import { type ToolPanelPayload } from '../../shared/tool-panel'

// Device-facing operations for paired devices carry the verified peer certificate
// fingerprint. See host-controller-execution.ts and the per-domain helpers. A device
// submission is a durable intent (recorded is not executed); the dispatcher
// checks the gate and durably marks dispatch before invoking the executor,
// fencing repeat dispatch without guaranteeing completion.

export { HOST_RESTARTED_DETAIL } from './host-controller-routing'

export class HostController {
  readonly authority: PairingAuthority
  readonly terminals = new RemoteTerminalOwnership()
  #ledger: SessionLedger
  #gateway: RemoteGateway
  #dispatcher: RemoteDispatcher
  #output: RunOutputLog
  #interactions: RemoteInteractionBroker
  #stops = new Map<string, AbortController>()
  #workspace: WorkspaceAuthorizer
  #fileDownloads: RemoteFileDownloads
  #injected: HostControllerDependencies
  #attachmentStore?: DesktopAttachmentStore
  #immediateDispatch: OrchestrationImmediateDispatchChecks
  #disposeExecution: () => void

  constructor(deps: HostControllerDependencies) {
    this.authority = new PairingAuthority(deps.pairing)
    this.#workspace = deps.workspace
    this.#fileDownloads = new RemoteFileDownloads(deps.workspace)
    this.#injected = deps
    this.#ledger = new SessionLedger({ store: deps.ledgerStore, onEvent: ledgerEventObserver(deps) })
    this.#attachmentStore = deps.attachmentStore ?? (deps.attachmentDirectory
      ? new DesktopAttachmentStore(deps.attachmentDirectory, (peer, id) => this.#ledger.intentRun(scopedIntentId(peer, id))?.lifecycle)
      : undefined)
    this.#output = new RunOutputLog({ store: deps.outputStore })
    this.#interactions = new RemoteInteractionBroker((runId, detail) => {
      const ledgerId = deps.orchestration?.ledgerIdForRun(runId) ?? runId
      // A delegated run starts in the orchestration outbox, without a second
      // intent in SessionLedger. Its question belongs to the executing run.
      if (deps.orchestration && this.#ledger.runState(ledgerId) === undefined) {
        deps.orchestration.onRunProgress(runId, detail)
      } else {
        this.#ledger.markProgress(ledgerId, detail)
      }
    })
    const wiring = createExecution({
      deps, authority: this.authority, ledger: this.#ledger, output: this.#output, fileDownloads: this.#fileDownloads,
      interactions: this.#interactions, stops: this.#stops,
      resolveAttachments: (routing) => this.#resolveAttachments(routing),
      releaseAttachments: (routing) => this.#releaseAttachments(routing)
    })
    this.#gateway = wiring.gateway
    this.#dispatcher = wiring.dispatcher
    this.#immediateDispatch = wiring.immediateDispatch
    this.#disposeExecution = wiring.dispose
  }

  /**
   * C4/W9: a writer with no request behind it still has to drive dispatch. These callers pump
   * because something the queue was waiting on has changed, so the deferred rows get a fresh look.
   */
  pump(): void {
    this.#dispatcher.wake()
    this.#dispatcher.pump()
  }

  // Startup only: reconcile orphaned dispatched runs and pump undispatched intents.
  recover(): void {
    recoverDispatchedLedgerRuns(this.#ledger, this.#injected.orchestration)
    this.#dispatcher.wake()
    this.#dispatcher.pump()
  }

  async cleanupAttachments(): Promise<void> { await this.#attachmentStore?.cleanup() }

  attachmentStart(peer: string, input: unknown): Promise<{ status: 'ready' }> {
    return startAttachment(this.#deps(), peer, input)
  }

  attachmentChunk(peer: string, input: unknown): Promise<{ offset: number }> {
    return chunkAttachment(this.#deps(), peer, input)
  }

  async attachmentCommit(peer: string, input: unknown): Promise<{ attachment: DesktopAttachmentReference }> {
    return await commitAttachment(this.#deps(), peer, input)
  }

  async readLocalAttachments(peer: string, references: Array<DesktopAttachmentReference & { kind: 'image'; dataBase64: '' }>): Promise<import('../../shared/runtime').AgentInputAttachment[]> {
    this.authorizeDevice(peer)
    const loaded = await readLocalAttachments(this.#attachmentStore, peer, references)
    this.authorizeDevice(peer)
    return loaded
  }

  async removeLocalAttachments(peer: string, attachmentIds: string[]): Promise<void> {
    this.authorizeDevice(peer)
    await releaseLocalAttachments(this.#attachmentStore, peer, attachmentIds)
    this.authorizeDevice(peer)
  }

  submitIntent(peerCertSHA256: string, input: { intentId: string; detail?: string; mode?: 'immediate' | 'queue' }): SubmitResult {
    return submitIntent(this.#deps(), peerCertSHA256, input)
  }

  async submitReceivedIntent(peer: string, input: { intentId: string; detail?: string; knownLogId?: string }): Promise<SubmitResult> {
    return await submitReceivedIntent(this.#deps(), peer, input)
  }


  intentStatus(peerCertSHA256: string, input: { intentId: string; knownLogId?: string }): { runId: string; state: RunLifecycle } {
    const { orchestration } = this.#injected
    if (orchestration) {
      this.authorizeDevice(peerCertSHA256)
      assertExpectedLog(orchestration, input.knownLogId)
      return orchestration.intentStatus(peerCertSHA256, scopedIntentId(peerCertSHA256, input.intentId))
    }
    assertExpectedLog(orchestration, input.knownLogId)
    return this.#gateway.intentStatus(peerCertSHA256, input)
  }

  resolveIntent(peerCertSHA256: string, input: { intentId: string }): { runId: string; state: RunLifecycle } {
    return resolveIntentCommand(this.#deps(), peerCertSHA256, input)
  }

  answerQuestion(peerCertSHA256: string, input: AnswerInput): RemoteQuestionAnswerReceipt {
    return answerRunQuestion(this.#deps(), peerCertSHA256, input)
  }

  // Trusted Mac UI answering a question of a device-started run. Same broker as
  // the device path, so whichever side answers first settles it exactly once.
  // `response.runId` is ignored: the caller resolved the ledger runId itself.
  // false = not accepted, like the Mac broker: no longer pending (answered on the
  // device or withdrawn) or not a valid answer to that question. A ledger write
  // failure still throws.
  answerOwnerQuestion(runId: string, response: AgentQuestionResponse): boolean {
    return answerOwnerRunQuestion(this.#deps(), runId, response)
  }

  // P8 §5: read-only machine summary for a paired device. Authorization is the same
  // verified peer check as every other device read; nothing here grants anything.
  async hostMetrics(peerCertSHA256: string): Promise<import('../../shared/host-metrics').HostMetricsSnapshot> {
    this.authorizeDevice(peerCertSHA256)
    if (!this.#injected.readHostMetrics) throw new Error('host_metrics_unavailable')
    return await this.#injected.readHostMetrics()
  }

  async readDesktop(peerCertSHA256: string, input: unknown): Promise<DesktopHostReadResult> {
    return await readDesktop(this.#deps(), peerCertSHA256, input)
  }

  releaseDesktopPeer(peer: string): Promise<void> { return this.#injected.desktopWorkbench?.release(peer) ?? Promise.resolve() }

  async desktopWorkbench(peer: string, input: unknown): Promise<unknown> {
    return await readDesktopWorkbench(this.#deps(), peer, input)
  }

  // Selecting is an explicit workspace grant, never a browse side effect.
  desktopDirectory(peerCertSHA256: string, input: unknown): DesktopDirectoryResult {
    return readDesktopDirectory(this.#deps(), peerCertSHA256, input)
  }

  private authorizeDevice(peerCertSHA256: string): void {
    if (!/^[a-f0-9]{64}$/.test(peerCertSHA256) || !this.authority.authorizesCertificate(peerCertSHA256)) {
      throw new RemoteInteractionError('device_not_authorized')
    }
  }

  // Narrow target routing needs the same verified-peer check as every existing
  // mobile operation. It deliberately exposes no pairing or workspace state.
  authorizeDevicePeer(peerCertSHA256: string): void { this.authorizeDevice(peerCertSHA256) }

  // Device-facing reads below: each one authorizes the same verified peer as every
  // other method, and none of them grants anything - a listed project still goes
  // through the workspace authorizer when a run targets it.
  listProjects(peerCertSHA256: string): RemoteProjectRef[] {
    return this.#gateway.listProjects(peerCertSHA256)
  }

  // Browsing stays inside a host-authorized project: no parent, no sibling.
  listDirectories(peerCertSHA256: string, input: { path?: string }): RemoteDirectoryListing {
    return this.#gateway.listDirectories(peerCertSHA256, input)
  }

  listDirectoriesPage(peerCertSHA256: string, input: RemoteDirectoryPageQuery): RemoteDirectoryPage {
    return this.#gateway.listDirectoriesPage(peerCertSHA256, input)
  }

  listProviders(peerCertSHA256: string): RemoteProviderRef[] {
    return this.#gateway.listProviders(peerCertSHA256)
  }

  async listProvidersFull(peerCertSHA256: string): Promise<RemoteProviderRef[]> {
    return this.#gateway.listProvidersFull(peerCertSHA256)
  }

  async listProviderControls(peerCertSHA256: string, query: Extract<RemoteProviderQuery, { detail: 'selected' }>): Promise<RemoteProviderRef> {
    return this.#gateway.listProviderControls(peerCertSHA256, query)
  }

  listCommands(peerCertSHA256: string, query: RemoteCommandQuery): Promise<RemoteCommandCatalog> {
    return this.#gateway.listCommands(peerCertSHA256, query)
  }

  // One object satisfies every device-facing deps interface; each helper reads
  // only its own fields, and `authorizeDevice` re-checks the peer every time.
  #deps(): SubmitDeps & DesktopReadDeps & ToolPanelDeps & RunControlDeps & SessionActionDeps & AttachmentDeps {
    const d = this.#injected
    return {
      authorizeDevice: (value) => this.authorizeDevice(value), toolPanels: d.toolPanels,
      ledger: this.#ledger, gateway: this.#gateway, dispatcher: this.#dispatcher, scopedIntentId,
      attachmentStore: this.#attachmentStore, store: this.#attachmentStore,
      readDesktop: d.readDesktop, desktopWorkbench: d.desktopWorkbench, desktopDirectories: d.desktopDirectories,
      providerControls: d.listProviderControls !== undefined,
      canProjectActions: d.projectAction !== undefined,
      canSessionActions: d.sessionAction !== undefined,
      canSessionFork: d.sessionFork !== undefined,
      canSessionDelete: d.sessionDelete !== undefined,
      hasHostAdminNotices: d.listHostAdminNotices !== undefined,
      canHostMetrics: d.readHostMetrics !== undefined,
      workspace: this.#workspace, projectAction: d.projectAction, sessionAction: d.sessionAction, sessionFork: d.sessionFork, sessionDelete: d.sessionDelete,
      isRemoteRun: runId => isRemoteRun(this.#ledger, runId) || Boolean(d.orchestration && this.#stops.has(runId)),
      macRun: (runId) => macRun({ ...(d.macRuns ? { macRuns: d.macRuns } : {}), workspace: this.#workspace }, runId, (code) => new RemoteInteractionError(code)), macRuns: d.macRuns,
      interactions: this.#interactions, stops: this.#stops, orchestration: d.orchestration, immediateDispatch: this.#immediateDispatch,
      pump: () => { this.#dispatcher?.pump() }
    }
  }

  async readToolPanel(peerCertSHA256: string, input: unknown): Promise<ToolPanelPayload> {
    return await readToolPanel(this.#deps(), peerCertSHA256, input)
  }

  async projectAction(peerCertSHA256: string, input: unknown): Promise<boolean> {
    return await runProjectAction(this.#deps(), peerCertSHA256, input)
  }

  async sessionAction(peerCertSHA256: string, input: unknown): Promise<boolean> {
    return await runSessionAction(this.#deps(), peerCertSHA256, input)
  }

  async sessionFork(peerCertSHA256: string, input: unknown): Promise<{ externalSessionId: string }> {
    return await runSessionFork(this.#deps(), peerCertSHA256, input)
  }

  async sessionDelete(peerCertSHA256: string, input: unknown): Promise<DeleteSessionResult> {
    return await runSessionDelete(this.#deps(), peerCertSHA256, input)
  }

  listSessions(peerCertSHA256: string): RemoteSessionRef[] {
    return this.#gateway.listSessions(peerCertSHA256)
  }

  listSessionsPage(peerCertSHA256: string, input: RemoteSessionPageQuery): RemoteSessionPage {
    return this.#gateway.listSessionsPage(peerCertSHA256, input)
  }

  async catalogSnapshot(peerCertSHA256: string, input: { revision?: string }): Promise<CatalogSnapshotReply> {
    return await catalogSnapshot({
      authorizeDevice: (peer) => this.authorizeDevice(peer),
      readDesktop: (peer, query) => this.readDesktop(peer, query),
      listProjects: (peer) => this.#gateway.listProjects(peer),
      ...(this.#injected.listRemovedProjects ? {
        listRemovedProjects: (peer: string): string[] => {
          this.authorizeDevice(peer)
          const seen = new Set<string>()
          const out: string[] = []
          for (const path of this.#injected.listRemovedProjects!()) {
            if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH || path.includes('\0') || seen.has(path)) continue
            seen.add(path)
            out.push(path)
            if (out.length >= MAX_PROJECTS) break
          }
          return out
        }
      } : {}),
      listProviders: (peer) => this.#gateway.listProviders(peer),
      ...(this.#injected.listHostAdminNotices ? { listHostAdminNotices: this.#injected.listHostAdminNotices } : {})
    }, peerCertSHA256, input)
  }

  // Asynchronous workspace read. The gateway authorizes the verified peer
  // before parsing the query and delegating to the workspace reader.
  readWorkspace(peerCertSHA256: string, query: unknown) {
    return this.#gateway.readWorkspace(peerCertSHA256, query)
  }

  readFileDownload(peerCertSHA256: string, query: unknown) {
    return this.#gateway.readFileDownload(peerCertSHA256, query)
  }

  closeReadResources(): void {
    this.#disposeExecution()
    this.#fileDownloads.dispose()
  }

  readHistoryPreview(peerCertSHA256: string, query: RemoteHistoryQuery): Promise<RemoteHistoryPreview> {
    return this.#gateway.readHistoryPreview(peerCertSHA256, query)
  }

  readHistoryVersion(peerCertSHA256: string, query: RemoteHistoryQuery): Promise<RemoteHistoryVersion> {
    return this.#gateway.readHistoryVersion(peerCertSHA256, query)
  }

  readHistory(peerCertSHA256: string, query: RemoteHistoryQuery): Promise<RemoteHistoryTurn[]> {
    return this.#gateway.readHistory(peerCertSHA256, query)
  }

  readHistoryPage(peerCertSHA256: string, query: RemoteHistoryPageQuery): Promise<RemoteHistoryPage> {
    return this.#gateway.readHistoryPage(peerCertSHA256, query)
  }

  readHistoryTurnsPage(peerCertSHA256: string, query: RemoteHistoryTurnsPageQuery): Promise<RemoteHistoryTurnsPage> {
    return this.#gateway.readHistoryTurnsPage(peerCertSHA256, query)
  }

  // Device-facing: the assistant's real streamed output CONTENT for one run,
  // strictly after the caller's cursor, authorized by the verified peer cert.
  runOutput(peerCertSHA256: string, input: { runId: string; cursor: number }): Promise<RunOutputPage> {
    return this.#gateway.pollOutput(peerCertSHA256, input)
  }

  // Device-facing: ask the Provider running this remote intent to stop. This is
  // a request, not a lifecycle: the ledger records `stop_requested` and the run
  // settles only when the Provider adapter reports its real result.
  stopRun(peerCertSHA256: string, input: { runId: string }): { status: 'requested' | 'already_requested' | 'not_running' } {
    return stopRun(this.#deps(), peerCertSHA256, input)
  }


  async #resolveAttachments(routing: RemoteIntentRouting): Promise<RemoteIntentRouting> {
    return await resolveIntentAttachments(this.#attachmentStore, routing)
  }

  async #releaseAttachments(routing: RemoteIntentRouting): Promise<void> {
    await releaseIntentAttachments(this.#attachmentStore, routing)
  }

  async idle(): Promise<void> {
    await this.#dispatcher.idle()
  }
}
