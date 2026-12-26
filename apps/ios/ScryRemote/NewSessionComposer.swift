import SwiftUI
import RemoteTransport

struct NewSessionComposer: View {
  /// Non-nil asks for the keyboard (`MessageComposer.focusTicket`).
  var focusTicket: Int?
  let drawerOpen: Bool

  @EnvironmentObject private var model: AppModel
  @Environment(RemoteRunStore.self) private var run
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.conversationTransition) private var transition
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var visible = false
  @State private var showProjects = false
  @State private var showProviders = false
  @Namespace private var selectionTransition

  private var composer: Binding<AppModel.ComposerDraft> {
    model.composerDraft(for: .newTask(targets.newTaskScope))
  }
  private var draft: String { composer.wrappedValue.text }
  private var paired: Bool {
    run.hasConnection && (targets.newTaskScope.isLocal || run.executionTargetAvailable)
  }
  private var canSend: Bool {
    paired && !run.isBusy && !composer.wrappedValue.isReadingPhotos &&
      run.chosen != nil && run.chosenProvider != nil && run.controlsReady &&
      !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let error = run.submitError {
        Notice(text: error, warning: true).padding(.horizontal, 4).padding(.bottom, 6)
      }
      if run.chosen == nil || run.chosenProvider == nil {
        Text(run.chosen == nil ? ConnectionCopy.chooseWorkspaceFirst : ConnectionCopy.chooseProviderToSend)
          .font(.system(size: 13)).foregroundStyle(Palette.dim)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8).padding(.bottom, 6)
      }
      if run.chosenProvider != nil, let notice = run.providerControlsNotice {
        HStack(spacing: 8) {
          Text(notice).font(.system(size: 13)).foregroundStyle(Palette.dim)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 0)
          if !run.providerControlsLoading {
            if run.permissionSelectionIssue != nil,
               let permissions = run.chosenProvider?.permissions, !permissions.isEmpty {
              PermissionRecoveryControl(options: permissions) { run.choosePermission($0) }
            }
            Button(run.controlsReady ? ConnectionCopy.refreshProviderControls : ConnectionCopy.retry) { run.retryProviderControls() }
              .font(.system(size: 13)).frame(minHeight: 44)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8).padding(.bottom, 6)
      }
      MessageComposer(draft: composer,
                      placeholder: paired ? ConnectionCopy.composerPlaceholder : ConnectionCopy.composerUnavailable,
                      disabled: !paired, sendDisabled: !canSend,
                      projectLabel: run.chosen?.label ?? ConnectionCopy.composerNeedsProject,
                      onProject: { showProjects = true }, providerId: run.chosenProvider?.id,
                      contextLabel: run.chosenProvider?.label ?? ConnectionCopy.composerNeedsProvider,
                      onContext: { showProviders = true }, selectionTransition: selectionTransition,
                      modelOptions: run.modelOptions, selectedModelId: run.chosenModelId,
                      modelSelectionIssue: run.modelSelectionIssue, onModel: { run.chooseModel($0) },
                      effortOptions: run.effortOptions, selectedEffort: run.chosenEffort,
                      onEffort: { run.chooseEffort($0) },
                      permissionOptions: run.chosenProvider?.permissions ?? [], selectedPermission: run.permissionMode,
                      permissionIssue: run.permissionSelectionIssue,
                      onPermission: { run.choosePermission($0) },
                      slashCommands: run.slashCommands, slashCommandsLoading: run.slashCommandsLoading,
                      slashCommandsReason: run.slashCommandsReason,
                      onRefreshSlashCommands: {
                        if let providerId = run.chosenProvider?.id, let cwd = run.chosen?.path {
                          run.loadCommands(providerId: providerId, cwd: cwd,
                                           agentProfileId: run.chosenProvider?.agentProfileId, force: true)
                        }
                      },
                      focusTicket: focusTicket, transitionSource: true) { send() }
        // Retire the previously focused editor when its surface goes behind
        // the drawer. The model owns the draft, including pending photo reads.
        .accessibilityHidden(drawerOpen)
        .id(drawerOpen)
    }
    .padding(.horizontal, 12).padding(.bottom, 6)
    // A discovered target can become ready without changing its identity.
    .task(id: paired ? targets.newTaskScope.id : nil) { if paired { run.loadProjects(); run.loadProviders() } }
    .onAppear { visible = true }
    .onDisappear { visible = false }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active, visible, paired, !run.isBusy, !run.providerControlsLoading { run.retryProviderControls() }
    }
    .sheet(isPresented: $showProjects) {
      ProjectPickerSheet { run.chooseProject($0); showProjects = false }
        .zoomDestination("project", in: selectionTransition)
    }
    .sheet(isPresented: $showProviders) {
      ProviderPickerSheet { run.chooseProvider($0); showProviders = false }
        .zoomDestination("provider", in: selectionTransition)
    }
  }

  private func send() {
    let message = composer.wrappedValue
    guard !message.isReadingPhotos, let providerId = run.chosenProvider?.id else { return }
    let payload = message.attachments.map(\.wireValue)
    if run.submit(prompt: message.text, providerId: providerId, attachments: payload) {
      if let identity = run.activeSessionIdentity { transition?.state.begin(.submission(identity), reduceMotion: reduceMotion) }
      composer.wrappedValue = .init()
      targets.focusNewTask()
      model.route = .chat
    }
  }
}
