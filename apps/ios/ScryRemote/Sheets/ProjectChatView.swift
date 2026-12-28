import SwiftUI
import RemoteTransport

@MainActor
struct ProjectChatView: View {
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(RemoteRunStore.self) private var run
  @Environment(\.scenePhase) private var phase
  @State private var reader: ProjectChatReader
  @State private var selected: G0Transport.RunProviderRef?
  @State private var showProviders = false
  @State private var stopTarget: String?
  @State private var followRequest = 0
  @State private var refreshTicket = 0
  @State private var reconnectingAt: ProjectChatRoute?
  @State private var following = true

  init(location: ProjectChatRoute) {
    _reader = State(initialValue: ProjectChatReader(location: location))
  }

  private var location: ProjectChatRoute { reader.location }
  private var session: ProjectChatSession? { reader.session }
  private var ownsScope: Bool {
    model.route == .projectChat(location) && targets.selectedScope == location.scope &&
      targets.targetScopes.contains(location.scope) && run.targetScope == (location.scope.isLocal ? nil : location.scope)
  }
  private var ready: Bool { ownsScope && run.hasConnection && (location.scope.isLocal || run.executionTargetAvailable) }

  private var identity: RemoteRunStore.SessionIdentity? {
    guard let session, ownsScope else { return nil }
    if let active = run.activeSessionIdentity, active.projectChat == session.target, run.hasUnresolvedRun {
      return active
    }
    let choice = session.task == nil && session.activeRunId == nil ? selected : nil
    guard let provider = choice?.id ?? session.providerId else { return nil }
    return .project(providerId: provider, agentProfileId: choice == nil ? session.agentProfileId : choice?.agentProfileId,
                    cwd: location.cwd, projectChat: session.target, scope: run.targetScope)
  }

  private var focused: Bool { identity != nil && run.activeSessionIdentity == identity }
  private var pending: RemoteRunStore.PendingSubmission? {
    guard let target = session?.target else { return nil }
    return run.outbox.first { $0.identity.projectChat == target && $0.failure == nil }
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      if !ownsScope {
        unavailable(.unavailable)
      } else if !location.scope.isLocal && !run.executionTargetAvailable {
        unavailable(.disconnected)
      } else if !run.hasConnection {
        unavailable(.unpaired)
      } else if let session, reader.history != nil {
        if session.task == nil, !session.snapshot.tasks.isEmpty {
          ProjectChatTasks(snapshot: session.snapshot, onOpen: openTask)
            .disabled(reader.failure != nil)
        }
        if let failure = reader.failure {
          Notice(text: ProjectChatCopy.failure(failure), warning: true)
        }
        ProjectChatTimeline(reader: reader, focused: focused, followRequest: followRequest,
                            following: $following, loadEarlier: loadEarlier)
        if let status { SessionStatusStrip(status: status) }
        if let pending, pending.uncertainty != nil {
          UnknownSendRecoveryBar(store: run, intentId: pending.intentId, showReconcile: true)
            .padding(.horizontal, 12)
        }
        if let identity { ConversationDraftChoices(page: identity, store: run) }
        composer(session)
      } else if let failure = reader.failure {
        unavailable(failure)
      } else {
        PlaceholderRows(label: ProjectChatCopy.reading, count: 5, rowHeight: 70, detail: true)
        Spacer(minLength: 0)
      }
    }
    .background(Palette.main)
    .environment(\.conversationProvider, identity.map { ConnectionCopy.providerLabel($0.providerId) } ?? "")
    .macLocalLinks(cwd: location.cwd)
    .task { await refresh(open: true, includeHistory: true) }
    .onDisappear { reader.invalidate() }
    .onChange(of: phase) { _, phase in
      if phase == .active { requestRefresh(afterReconnect: true) }
      else if phase == .background { reader.invalidate() }
    }
    .onChange(of: ready) { _, value in
      if value { requestRefresh(afterReconnect: true) } else { reader.invalidate() }
    }
    .onChange(of: run.projectConnectionRevision) { _, revision in
      if revision != nil, reader.waitingForConnection, !reader.refreshing { requestRefresh(afterReconnect: true) }
    }
    .onChange(of: run.liveRuns) { old, new in
      if old.filter({ $0.cwd == location.cwd }) != new.filter({ $0.cwd == location.cwd }) { requestRefresh() }
    }
    .onChange(of: run.terminalDrainCompleted) { _, done in if done && focused { requestRefresh() } }
    .onChange(of: following) { _, value in if value { requestRefresh() } }
    .onReceive(NotificationCenter.default.publisher(for: G0Transport.SubscriptionCatalogChange.received)
      .receive(on: RunLoop.main)) { event in
      if let change = event.object as? G0Transport.SubscriptionCatalogChange,
         change.gatewayHostId == location.scope.gatewayHostId, change.target == location.scope.targetBinding {
        requestRefresh()
      }
    }
    .task(id: refreshTicket) {
      guard refreshTicket > 0 else { return }
      do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
      guard phase == .active, ready, reconnectingAt != nil || canRefresh else { return }
      await refresh(open: false, includeHistory: following, reconnectingAt: reconnectingAt)
    }
    .sheet(isPresented: $showProviders) {
      ProviderPickerSheet { provider in
        guard ready, canChooseProvider, provider.available else { return }
        selected = provider
        prepare()
      }
    }
    .confirmationDialog(ConversationCopy.stopTitle,
                        isPresented: Binding(get: { stopTarget != nil }, set: { if !$0 { stopTarget = nil } }),
                        titleVisibility: .visible, presenting: stopTarget) { stopping in
      Button(ConversationCopy.stop, role: .destructive) {
        guard ready, focused, run.runId == stopping else { return }
        run.stopRun()
      }
    } message: { _ in
      Text(ConversationCopy.stopDetail)
    }
  }

  private var header: some View {
    RemoteHeader(title: session?.task?.title ?? (location.parent == nil ? ProjectChatCopy.main : ProjectChatCopy.taskFallback),
                 subtitle: ProjectChatCopy.subtitle(location.scope.label, project: location.label),
                 providerId: identity?.providerId, backAction: { model.goBack() }) {
      CircleButton(symbol: "arrow.clockwise", label: ProjectChatCopy.refreshStatus,
                   disabled: reader.refreshing || reader.loadingOlder) {
        Task { await refresh(open: reader.rootId == nil, includeHistory: true) }
      }
      .accessibilityIdentifier("project-chat-refresh")
    }
  }

  private func unavailable(_ error: ProjectChatFailure) -> some View {
    EmptyState(title: ProjectChatCopy.failure(error), symbol: "exclamationmark.triangle",
               action: ownsScope ? .init(label: ConnectionCopy.retry, refresh: true, busy: reader.refreshing,
                                        perform: { Task { await refresh(open: reader.rootId == nil, includeHistory: true) } }) : nil)
      .accessibilityIdentifier("project-chat-unavailable")
  }

  private var canRefresh: Bool {
    reader.rootId != nil && (reader.failure == nil || reader.failure == .disconnected)
  }

  private func requestRefresh(afterReconnect: Bool = false) {
    guard phase == .active, ready, case let .projectChat(route) = model.route else { return }
    let recover = afterReconnect && reader.waitingForConnection
    guard recover || canRefresh else { return }
    reconnectingAt = recover ? route : nil
    refreshTicket += 1
  }

  private func refresh(open: Bool, includeHistory: Bool, reconnectingAt route: ProjectChatRoute? = nil) async {
    guard ownsScope else { return }
    let generation = run.generation
    let previous = run.activeSessionIdentity
    await reader.refresh(using: ready ? run.makeClient() : nil, open: open, includeHistory: includeHistory,
                         reconnectingAt: route)
    guard !Task.isCancelled, ready, reader.failure == nil, let session, reader.history != nil else { return }
    run.recordSuccess()
    if open, run.generation == generation, previous == run.activeSessionIdentity,
       previous?.projectChat != session.target, run.hasUnresolvedRun,
       run.pendingSubmission == nil, run.runId != nil, !run.observationInterrupted {
      _ = run.detachFocusedRun()
    }
    if session.activeRunId != nil { selected = nil }
    prepare()
  }

  private func prepare() {
    guard ready, let session, reader.failure == nil else { return }
    guard let identity else {
      if !run.hasUnresolvedRun { run.loadProviders() }
      return
    }
    guard run.prepareProjectConversation(identity) else { return }
    if let active = session.activeRunId {
      _ = run.resumeObservation(runId: active, project: identity)
    }
  }

  private func loadEarlier() {
    guard ready, let client = run.makeClient() else { return }
    Task { await reader.loadOlder(using: client) }
  }

  private func openTask(_ task: G0Transport.ProjectChatTask) {
    guard ready, reader.failure == nil, let session, session.task == nil,
          session.snapshot.tasks.contains(task), let id = task.conversationId else { return }
    model.openProjectChat(scope: location.scope, cwd: location.cwd, label: location.label,
                          target: .init(rootId: session.target.rootId, conversationId: id))
  }

  private var canChooseProvider: Bool {
    session?.task == nil && session?.activeRunId == nil && !run.hasUnresolvedRun && pending == nil
  }

  private var status: SessionStatusLine? {
    guard ready else { return .offline }
    if focused, let line = SessionStatusLine.focusedRun(run, onAnswer: { model.showRunQuestion = true },
                                                       onStop: { stopTarget = run.runId }) { return line }
    if run.hasUnresolvedRun && !focused {
      return .init(text: ProjectChatCopy.pendingElsewhere, tone: .warning,
                   action: .init(title: ProjectChatCopy.backToRun, perform: { model.returnToRun(scope: location.scope) }))
    }
    if let pending {
      return .init(text: pending.uncertainty == nil ? ConnectionCopy.sending : ConnectionCopy.targetResultUnknown,
                   busy: pending.uncertainty == nil)
    }
    if session?.task?.blocker == "message_approval" { return .init(text: ProjectChatCopy.desktopApproval, tone: .attention) }
    if session?.task?.blocker != nil { return .init(text: ProjectChatCopy.awaitingQuestion, tone: .attention) }
    if session?.activeRunId != nil && !focused { return .init(text: ProjectChatCopy.unavailableRun, tone: .warning) }
    if session?.task == nil && session?.snapshot.delegationDisabled == true { return .init(text: ProjectChatCopy.disabled) }
    if session?.task == nil && identity?.providerId == "claude" { return .init(text: ProjectChatCopy.noDelegation) }
    if focused, let queued = run.queuedSendNotice, run.queuedSendNoticeIdentity == identity { return .init(text: queued) }
    return nil
  }

  private func composer(_ session: ProjectChatSession) -> some View {
    let draft = model.composerDraft(for: .project(location.scope, session.target))
    let matches = focused && identity.map(run.selectionMatches) == true
    let busy = run.hasUnresolvedRun || session.activeRunId != nil
    let canQueue = focused && run.canQueueBehindLiveRun && !run.terminalLifecycleKnown
    let reason = identity.flatMap { run.composerBlockReason(for: $0) }
    let enabled = ready && reader.failure == nil && matches && reason == nil &&
      session.task?.status != "revoked" && pending == nil && (!busy || canQueue)
    return MessageComposer(draft: draft,
      placeholder: busy ? ConversationCopy.busyInput : (session.task == nil ? ProjectChatCopy.compose : ConversationCopy.followUpInput),
      sendDisabled: !enabled || draft.wrappedValue.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      sendBlockReason: session.task?.status == "revoked" ? ProjectChatCopy.readOnly : (busy || identity == nil ? nil : reason),
      onRestoreContext: !busy && identity != nil && reason != nil && !run.providerControlsLoading && !run.requiresPermissionChoice
        ? { restoreControls() } : nil,
      providerId: identity?.providerId,
      contextLabel: identity.map { ConnectionCopy.providerLabel($0.providerId) } ?? ProjectChatCopy.chooseProvider,
      onContext: { showProviders = true }, contextLocked: !canChooseProvider || !ready,
      modelOptions: matches ? run.modelOptions : [], selectedModelId: matches ? run.chosenModelId : nil,
      modelSelectionIssue: matches ? run.modelSelectionIssue : nil, onModel: { run.chooseModel($0) },
      effortOptions: matches ? run.effortOptions : [], selectedEffort: matches ? run.chosenEffort : nil,
      onEffort: { run.chooseEffort($0) },
      permissionOptions: matches ? run.permissionOptions : [], selectedPermission: matches ? run.permissionMode : "default",
      permissionIssue: matches ? run.permissionSelectionIssue : nil, onPermission: { run.choosePermission($0) },
      slashCommands: matches ? run.slashCommands : [], slashCommandsLoading: matches && run.slashCommandsLoading,
      slashCommandsReason: matches ? run.slashCommandsReason : nil,
      onRefreshSlashCommands: {
        guard matches, let identity else { return }
        run.loadCommands(providerId: identity.providerId, cwd: location.cwd, agentProfileId: identity.agentProfileId, force: true)
      }) {
        guard enabled, ready, let identity, identity.projectChat == session.target,
              reader.session == session, reader.failure == nil else { return }
        if model.sendChatDraft(for: identity, from: run) { followRequest += 1 }
      }
      .padding(.horizontal, 12).padding(.bottom, 5)
  }

  private func restoreControls() {
    guard let identity, ready else { return }
    if focused && run.restoredControlsBlockSend, run.useProviderDefaultsForRestoredControls() { return }
    guard run.prepareProjectConversation(identity) else { return }
    run.loadSessionProviderControls(providerId: identity.providerId, agentProfileId: identity.agentProfileId,
                                    cwd: location.cwd, force: true)
  }
}
