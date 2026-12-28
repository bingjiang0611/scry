import SwiftUI
import RemoteTransport

// One projection for local and forwarded rows: all navigation keeps the row's
// immutable scope, including when two hosts expose identical session ids.
struct SidebarDrawer: View {
  let onCollapse: () -> Void
  let onNewSession: (ExecutionTargetScope, String?) -> Void
  let onOpenSettings: () -> Void
  let isPresented: Bool
  @AccessibilityFocusState private var newSessionFocused: Bool

  @EnvironmentObject var model: AppModel
  @Environment(RemoteRunStore.self) var run
  @Environment(ExecutionTargetCoordinator.self) var targets
  @Environment(FleetStore.self) private var fleet
  @StateObject private var actions = SessionActionCenter()
  @State private var expandedProjects: Set<String> = []
  @GestureState private var touchingSessions = false
  @State private var refreshToastVisible = false
  @State private var refreshDetails: CatalogRefreshDetailsSnapshot?
  @State private var manualRefreshing = false
  @State private var refreshToastID = 0
  #if DEBUG
  @State private var refreshCommit: CheckedContinuation<Void, Never>?
  #endif
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var failure: RemoteRunStore.CatalogRefreshFailure? {
    targets.refreshIssues.first?.failure ?? targets.homeFailure
  }
  private var refreshing: Bool { targets.homeLoading || manualRefreshing }

  var body: some View {
    mainColumn
    .background(Palette.sidebar)
    .overlay(alignment: .top) {
      #if DEBUG
      if let refreshCommit {
        Button("完成测试目录写入") {
          self.refreshCommit = nil
          refreshCommit.resume()
        }.accessibilityIdentifier("complete-test-refresh")
      }
      #endif
      if refreshToastVisible && failure == nil {
        Text(ConnectionCopy.refreshSuccess).font(Typography.meta.weight(.semibold))
          .foregroundStyle(Palette.main).padding(.horizontal, 16).frame(minHeight: 36)
          .background(Palette.fg, in: Capsule()).padding(.top, 64).transition(Motion.fade)
          .accessibilityIdentifier("home-refresh-success")
      }
    }
    .overlay(alignment: .bottom) {
      if let toast = actions.toast {
        SessionActionToast(toast: toast,
                           onUndo: { actions.undoArchive(run: targets.localStore) },
                           onDismiss: { actions.dismissToast() })
      }
    }
    .animation(Motion.animation(refreshToastVisible ? .enter : .exit, reduceMotion: reduceMotion), value: refreshToastVisible)
    .task(id: refreshToastID) {
      guard refreshToastVisible else { return }
      do { try await Task.sleep(for: .milliseconds(2_600)) } catch { return }
      refreshToastVisible = false
    }
    // The shell owns `targets.setHomeVisible(_:)`: the list counts as visible
    // only while the drawer is open, and the shell outlives one collapse.
    .onChange(of: isPresented, initial: true) { _, open in
      newSessionFocused = open
      guard open, run.hasConnection else { return }
      // Badge counts are a host read; failures stay silent here and surface on
      // the notification screen itself.
      Task {
        fleet.activate(scopeID: targets.selectedScope.id, client: targets.selectedStore.makeClient())
        await fleet.refreshUnreadCount()
      }
    }
    .onDisappear {
      refreshToastVisible = false
      #if DEBUG
      refreshCommit?.resume()
      refreshCommit = nil
      #endif
    }
    .sheet(item: $refreshDetails) { details in
      CatalogRefreshDetails(failure: details.failure, lastFullRefresh: details.lastFullRefresh,
                            address: details.address, paired: details.paired, issues: details.issues)
        .presentationDetents([.medium, .large])
        #if DEBUG
        .task {
          if ProcessInfo.processInfo.arguments.contains("-uiResolveRefreshDetails"), run.prepareRefreshDetailsFixture() {
            await targets.refreshHome()
          }
        }
        #endif
    }
    .alert(ConnectionCopy.renameTitle, isPresented: renamePresented) {
      TextField(ConnectionCopy.renameField, text: $actions.renameText)
      Button(ConnectionCopy.save) { actions.confirmRename(run: targets.localStore) }
      Button(ConnectionCopy.cancel, role: .cancel) { actions.renameTarget = nil }
    }
    .confirmationDialog(ConnectionCopy.archivedRunningConfirmTitle, isPresented: archiveConfirmPresented, titleVisibility: .visible) {
      Button(ConnectionCopy.actionArchiveAndStop, role: .destructive) { actions.confirmArchive(run: targets.localStore) }
      Button(ConnectionCopy.cancel, role: .cancel) { actions.archiveTarget = nil }
    } message: {
      Text(ConnectionCopy.archivedRunningConfirmBody)
    }
    .confirmationDialog(ConnectionCopy.deleteConfirmTitle, isPresented: deleteConfirmPresented, titleVisibility: .visible) {
      Button(ConnectionCopy.actionDelete, role: .destructive) { actions.confirmDelete(run: targets.localStore) }
      Button(ConnectionCopy.cancel, role: .cancel) { actions.deleteTarget = nil }
    } message: {
      Text(ConnectionCopy.deleteConfirmBody)
    }
    .alert(ConnectionCopy.sessionActionFailedTitle, isPresented: failurePresented) {
      Button(ConnectionCopy.ok) { actions.failure = nil }
    } message: {
      Text(actions.failure ?? "")
    }
    // Loading the catalog on arrival belongs to the shell so the first drawer
    // open already has rows; this view never fetches on its own schedule.
  }

  private var catalogVerified: Bool {
    !targets.visibleScopes.isEmpty && targets.visibleScopes.allSatisfy {
      if case .verified = targets.store(for: $0).catalogEvidence { return true }
      return false
    }
  }

  private var mainColumn: some View {
    VStack(spacing: 0) {
      header
      newSessionRow
      fleetRows
      searchField
      ScrollView {
        VStack(spacing: 0) {
          if let failure { refreshFailure(failure) }
          currentTasks
          backgroundSends
          if targets.visibleScopes.contains(where: { if case .unverifiedCache = targets.store(for: $0).catalogEvidence { return true }; return false }), failure == nil {
            Text(ConnectionCopy.unverifiedCache).font(Typography.meta).foregroundStyle(Palette.dim)
              .frame(maxWidth: .infinity, alignment: .leading).padding(12)
              .background(Palette.panel2, in: RoundedRectangle(cornerRadius: 12))
              .padding(.horizontal, 16).padding(.top, 8)
          }
          if !run.hasConnection { notPairedEmpty }
          HomeSessions(expandedProjects: $expandedProjects, touching: touchingSessions,
                       canShowEmpty: run.hasConnection && failure == nil && !refreshing && catalogVerified,
                       drawerOpen: isPresented, onOpen: open, onOpenProject: openProject, onNewTask: onNewSession,
                       onRowAction: handle,
                       onOpenTool: { kind in
                         let scope = targets.toolPanelScope
                         onCollapse()
                         model.route = .toolPanel(kind, scope)
                       })
          if run.hasConnection && targets.homeSessions.isEmpty && refreshing {
            PlaceholderRows(label: ConnectionCopy.readingSessions, count: 6, rowHeight: 48).padding(.top, 8)
          }
        }
      }
      .scrollIndicators(.hidden).scrollDismissesKeyboard(.interactively)
      .scrollBounceBehavior(.always, axes: .vertical)
      .accessibilityIdentifier("sidebar-session-list")
      .refreshable { await showManualRefresh() }
      // Observe the scroll surface itself; a child DragGesture steals its pan.
      .simultaneousGesture(DragGesture(minimumDistance: 0).updating($touchingSessions) { _, value, _ in value = true })
      footer
    }
  }

  // The drawer's own entry point for a new session: the shell owns the context
  // reset, the collapse and the keyboard so all three entries behave alike.
  private var newSessionRow: some View {
    Button { onNewSession(targets.newTaskScope, nil) } label: {
      HStack(spacing: 10) {
        Image(systemName: Symbol.compose).font(.system(size: 19))
        Text(ConnectionCopy.newSession).font(Typography.rowTitle.weight(.semibold)).lineLimit(1)
        Spacer(minLength: 0)
      }
      .foregroundStyle(Palette.fg).padding(.horizontal, 12).frame(minHeight: 44)
      .background(Palette.main, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.border))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("drawer-new-session")
    .accessibilityFocused($newSessionFocused)
    .padding(.horizontal, 12).padding(.top, 4)
  }

  private var fleetRows: some View {
    HStack(spacing: 8) {
      fleetEntry(symbol: "calendar.badge.clock", title: FleetCopy.schedulesTitle, badge: nil,
                 identifier: "drawer-fleet-schedules") { model.route = .fleet }
      fleetEntry(symbol: Symbol.bell, title: FleetCopy.notificationsTitle,
                 badge: fleet.confirmedUnread, identifier: "drawer-fleet-notifications") {
        model.route = .notifications
      }
    }
    .padding(.horizontal, 12).padding(.top, 8)
  }

  private func fleetEntry(symbol: String, title: String, badge: Int?, identifier: String,
                          open: @escaping () -> Void) -> some View {
    Button {
      onCollapse()
      open()
    } label: {
      HStack(spacing: 7) {
        Image(systemName: symbol).font(.system(size: 15))
        Text(title).font(Typography.meta.weight(.semibold)).lineLimit(1)
        Spacer(minLength: 0)
        if let badge, badge > 0 {
          Text(FleetCopy.unreadCount(badge))
            .font(.system(size: 10, weight: .bold)).foregroundStyle(Palette.onAccent)
            .padding(.horizontal, 5).frame(minHeight: 16)
            .background(Palette.bad, in: Capsule())
        }
      }
      .foregroundStyle(Palette.fg).padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 40)
      .background(Palette.main, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.border))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(badge.map { $0 > 0 ? "\(title)，\(FleetCopy.unreadSummary($0))" : title } ?? title)
    .accessibilityIdentifier(identifier)
  }

  private var footer: some View {
    HStack(spacing: 4) {
      Text(ConnectionCopy.panelProvenance(targets.filterLabel,
        readAt: targets.lastFullRefresh?.formatted(date: .omitted, time: .shortened)))
        .font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(1)
      Spacer(minLength: 0)
      PlainIcon(symbol: Symbol.gear, label: ConnectionCopy.settings) { onOpenSettings() }
    }
    .padding(.leading, 16).padding(.trailing, 6)
    .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1) }
  }

  private var searchField: some View {
    HStack(spacing: 9) {
      Image(systemName: Symbol.search).font(Typography.reply).foregroundStyle(Palette.dim)
      TextField(ConnectionCopy.searchSessions, text: $model.query).font(Typography.rowTitle)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
        .accessibilityIdentifier("home-search")
        .accessibilityHidden(!isPresented)
        .id(isPresented)
      if !model.query.isEmpty {
        Button { model.query = "" } label: {
          Image(systemName: "xmark.circle.fill").font(Typography.reply).foregroundStyle(Palette.dim2)
            .frame(width: 44, height: 44)
        }.buttonStyle(.plain).accessibilityLabel(ConnectionCopy.clearSearch).accessibilityIdentifier("home-search-clear")
      }
    }
    .padding(.leading, 12).frame(minHeight: 38)
    .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3))
    .padding(.horizontal, 16).padding(.vertical, 6)
  }

  private var header: some View {
    HStack(spacing: 0) {
      Menu {
        Button {
          targets.selectFilter(.all)
        } label: {
          if allHostsSelected { Label(ConnectionCopy.allHosts, systemImage: "checkmark") }
          else { Text(ConnectionCopy.allHosts) }
        }
        ForEach(targets.targetScopes) { target in
          Button {
            targets.selectFilter(.target(target))
          } label: {
            if isSelected(target) { Label(target.label, systemImage: "checkmark") }
            else { Text(target.label) }
          }
        }
      } label: {
        hostChip
      }
      .accessibilityLabel(ConnectionCopy.filterHosts)
      .accessibilityValue(targets.filterLabel)
      .accessibilityHint(hostStatusText)

      Spacer(minLength: 4)
      MoreMenu {
        Button { model.route = .pair } label: { Label(ConnectionCopy.connectMac, systemImage: Symbol.link) }
          .accessibilityIdentifier("drawer-connect-mac")
        Button { model.route = .settings } label: { Label(ConnectionCopy.settings, systemImage: Symbol.gear) }
      }
      Button { onCollapse() } label: {
        Image(systemName: Symbol.sidebar).font(.system(size: 22))
          .foregroundStyle(Palette.fg).frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(ConnectionCopy.closeSidebar)
      .accessibilityIdentifier("sidebar-close")
    }
    .padding(.horizontal, 16).frame(minHeight: 48)
  }

  private var allHostsSelected: Bool {
    if case .all = targets.homeFilter { return true }
    return false
  }

  private func isSelected(_ target: ExecutionTargetScope) -> Bool {
    if case let .target(selected) = targets.homeFilter { return selected.id == target.id }
    return false
  }

  // Honest reachability: a paired grant alone is not a green connection.
  private var statusStore: RemoteRunStore {
    switch targets.homeFilter {
    case .all: return run
    case let .target(scope): return targets.store(for: scope)
    }
  }
  private var hostStatusColor: Color {
    let store = statusStore
    guard store.hasConnection else { return Palette.dim2 }
    if store.reachable == false { return Palette.bad }
    if !store.executionTargetAvailable { return Palette.warn }
    if store.reachable == true { return Palette.ok }
    return Palette.warn
  }
  private var hostStatusText: String {
    let store = statusStore
    guard store.hasConnection else { return ConnectionCopy.statusNotPaired }
    if store.reachable == false { return ConnectionCopy.statusOffline }
    if !store.executionTargetAvailable { return ConnectionCopy.statusTargetUnavailable }
    if store.reachable == true { return ConnectionCopy.statusConnected }
    return ConnectionCopy.statusUnverified
  }

  private var hostChip: some View {
    HStack(spacing: 7) {
      if refreshing {
        ProgressView().controlSize(.mini).accessibilityLabel(ConnectionCopy.refreshing)
      } else {
        Circle().fill(hostStatusColor).frame(width: 7, height: 7).accessibilityHidden(true)
      }
      Text(targets.filterLabel).font(Typography.headerTitle).lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
      Image(systemName: Symbol.chevrons).font(Typography.meta).foregroundStyle(Palette.dim)
    }
    .foregroundStyle(Palette.fg)
    .padding(.horizontal, 14).frame(minHeight: 36)
    .background(Palette.panel2, in: Capsule())
    .fixedSize(horizontal: true, vertical: false)
    .frame(minHeight: 44).contentShape(Rectangle())
  }

  private var renamePresented: Binding<Bool> {
    Binding(get: { actions.renameTarget != nil }, set: { if !$0 { actions.renameTarget = nil } })
  }
  private var archiveConfirmPresented: Binding<Bool> {
    Binding(get: { actions.archiveTarget != nil }, set: { if !$0 { actions.archiveTarget = nil } })
  }
  private var deleteConfirmPresented: Binding<Bool> {
    Binding(get: { actions.deleteTarget != nil }, set: { if !$0 { actions.deleteTarget = nil } })
  }
  private var failurePresented: Binding<Bool> {
    Binding(get: { actions.failure != nil }, set: { if !$0 { actions.failure = nil } })
  }

  private func openProject(_ root: HomeSessionCatalog.Root) {
    guard targets.targetScopes.contains(root.scope) else { return }
    onCollapse()
    model.openProjectChat(scope: root.scope, cwd: root.cwd, label: root.label, target: root.target)
  }

  private func open(_ row: ExecutionTargetCoordinator.HomeSession) {
    guard let opened = row.openedSession else { return }
    // The session opens behind the drawer, so the list must not stay on top of it.
    onCollapse()
    targets.select(row.scope)
    model.open(opened, run: targets.store(for: row.scope))
  }

  private func handle(_ row: ExecutionTargetCoordinator.HomeSession, _ action: SessionRowAction) {
    actions.dispatch(action, session: row.session, run: targets.store(for: row.scope))
  }

  private func manualRefresh() { Task { await showManualRefresh() } }
  @MainActor private func showManualRefresh() async {
    guard !manualRefreshing else { return }
    manualRefreshing = true; refreshToastVisible = false
    defer { manualRefreshing = false }
    #if DEBUG
    // Let the UI test release the simulated host write after the pull gesture
    // settles. The normal cache commit and coordinator decide success.
    let pauseCommit = ProcessInfo.processInfo.arguments.contains("-uiPauseManualRefresh") && run.prepareRefreshDetailsFixture()
    if pauseCommit {
      let pendingCommit = $refreshCommit
      run.catalogFixture?.beforePersist = { @MainActor in
        await withCheckedContinuation { pendingCommit.wrappedValue = $0 }
      }
    }
    defer { if pauseCommit { run.catalogFixture = nil } }
    #endif
    // SwiftUI can cancel its refreshable task as the refreshed view is rebuilt.
    // The coordinator's committed result, not that UI task, proves refresh success.
    guard await targets.refreshHome() else { return }
    refreshToastID += 1; refreshToastVisible = true
  }
  private func refreshFailure(_ failure: RemoteRunStore.CatalogRefreshFailure) -> some View {
    let lastFullRefresh = targets.lastFullRefresh
    let address = run.hostLabel
    let paired = run.hasConnection
    let issues = targets.refreshIssues
    return CatalogRefreshBanner(failure: failure, lastFullRefresh: lastFullRefresh, refreshing: refreshing,
      summary: issues.first?.summary,
      onRetry: { if failure.requiresPairing { model.route = .pair } else { manualRefresh() } },
      onDetails: {
        refreshDetails = CatalogRefreshDetailsSnapshot(failure: failure, lastFullRefresh: lastFullRefresh,
                                                       address: address, paired: paired, issues: issues)
      })
  }

  private var currentTasks: some View {
    ForEach(targets.pendingScopes) { scope in
      let store = targets.store(for: scope)
      if store.hasUnresolvedRun {
        Button { model.returnToRun(scope: scope) } label: {
          HStack {
            Image(systemName: store.observationInterrupted ? "wifi.exclamationmark" : "bubble.left.and.bubble.right")
            VStack(alignment: .leading, spacing: 3) {
              Text(ConnectionCopy.returnToTask(scope.label)).font(Typography.rowTitle.weight(.semibold))
              Text(store.hasUncertainSubmission ? ConnectionCopy.targetResultUnknown :
                   store.observationInterrupted ? ConnectionCopy.interruptedRun :
                   store.lifecycle == .submitting ? ConnectionCopy.sending : ConnectionCopy.running)
                .font(Typography.meta).foregroundStyle(Palette.dim)
            }
            Spacer()
            Image(systemName: "chevron.right")
          }.padding(14).background(Palette.panel2, in: RoundedRectangle(cornerRadius: 12))
        }.buttonStyle(.plain).padding(.horizontal, 16).padding(.vertical, 8)
      }
    }
  }

  private var backgroundSends: some View {
    ForEach(targets.targetScopes) { scope in
      let store = targets.store(for: scope)
      if !store.backgroundSends.isEmpty {
        VStack(alignment: .leading, spacing: 0) {
          sectionTitle(ConnectionCopy.pendingMessages(scope.label))
          ForEach(store.backgroundSends) { pending in
            VStack(alignment: .leading, spacing: 6) {
              HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                  Text(pending.routing.prompt).font(Typography.rowTitle).lineLimit(2)
                  Text(pending.uncertainty != nil ? ConnectionCopy.targetResultUnknown :
                       pending.failure.map(ConnectionCopy.rejectedMessage) ??
                       ConnectionCopy.rowContext(host: nil, project: projectName(pending.routing.cwd), provider: pending.routing.providerId))
                    .font(Typography.meta).foregroundStyle(pending.failure == nil ? Palette.dim : Palette.bad).lineLimit(2)
                }
                Spacer(minLength: 8)
                if pending.uncertainty == nil, pending.failure == nil {
                  ProgressView().controlSize(.small).accessibilityLabel(ConnectionCopy.sending)
                } else if pending.uncertainty == nil {
                  Button { store.discardRejectedSend(pending.intentId) } label: {
                    Image(systemName: "xmark").font(Typography.meta.weight(.semibold)).frame(width: 44, height: 44)
                  }.buttonStyle(.plain).foregroundStyle(Palette.dim).accessibilityLabel(ConnectionCopy.remove)
                }
              }
              if pending.uncertainty != nil {
                UnknownSendRecoveryBar(store: store, intentId: pending.intentId, showReconcile: true)
              }
              if let target = pending.identity.projectChat {
                Button(ProjectChatCopy.openConversation) {
                  onCollapse()
                  model.openProjectChat(scope: scope, cwd: pending.routing.cwd,
                                        label: projectName(pending.routing.cwd), target: target)
                }
                .font(Typography.meta.weight(.semibold)).frame(minHeight: 44)
              }
            }.padding(.vertical, 12)
          }
        }.padding(12).background(Palette.panel2, in: RoundedRectangle(cornerRadius: 12))
          .padding(.horizontal, 16).padding(.vertical, 8)
      }
    }
  }

  private var notPairedEmpty: some View {
    EmptyState(title: ConnectionCopy.unpairedDevice, symbol: Symbol.laptop, size: .card,
               action: .init(label: ConnectionCopy.connectMac, perform: { model.route = .pair }))
      .padding(.horizontal, 16).padding(.vertical, 12)
  }

  private func sectionTitle(_ title: String) -> some View {
    Text(title).font(Typography.meta.weight(.semibold)).tracking(0.6).foregroundStyle(Palette.dim)
      .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 18).padding(.bottom, 2)
  }

  private func projectName(_ cwd: String) -> String { cwd.split(separator: "/").last.map(String.init) ?? cwd }
}
