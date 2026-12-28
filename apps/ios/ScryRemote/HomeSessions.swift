import SwiftUI
import RemoteTransport

extension ExecutionTargetCoordinator.HomeSession {
  // Catalog row identity includes its host scope. Navigation deliberately uses
  // the external session id and an unscoped local owner; transitions must match
  // that actual destination, not substitute the catalog key.
  var openedSession: OpenedSession? {
    guard session.projectMain != true, let external = session.externalSessionId, !external.isEmpty else { return nil }
    return OpenedSession(providerId: session.providerId, agentProfileId: session.agentProfileId,
      cwd: session.cwd, externalSessionId: external, label: session.label,
      isActive: session.isActive == true, scope: scope.isLocal ? nil : scope)
  }
}

enum HomeTab: String, CaseIterable, Identifiable {
  case projects, activity
  var id: String { rawValue }
  var label: String { self == .projects ? ConnectionCopy.tabProjects : ConnectionCopy.tabActivity }
}

// Read-only projection. Only evidence can put a session in Activity: a live run
// for the two live sections, and the host's own persisted last-turn outcome for
// Completed. Neither the catalog's isActive flag nor a timestamp is evidence of
// a current/outcome state.
struct HomeSessionCatalog: Equatable {
  typealias Row = ExecutionTargetCoordinator.HomeSession
  enum Activity { case waiting, running, completed }
  struct Root: Identifiable, Equatable {
    let scope: ExecutionTargetScope
    let cwd: String
    let label: String
    var target: G0Transport.ProjectChatTarget? = nil
    var id: String { scope.id + "\u{1f}" + cwd }
  }
  struct Project: Identifiable, Equatable {
    let root: Root
    let sessions: [Row]
    var id: String { root.id }
    var scope: ExecutionTargetScope { root.scope }
    var cwd: String { root.cwd }
    var label: String { root.label }
  }
  let rows: [Row]
  let waiting: [Row]
  let running: [Row]
  let completed: [Row]
  let pinned: [Row]
  let projects: [Project]
  private let activityRoots: [Row.ID: Root]

  init(rows: [Row], query: String, roots: [Root] = [], activity: (Row) -> Activity?) {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let authorized = Dictionary(roots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    func matches(_ root: Root) -> Bool {
      needle.isEmpty || [root.label, root.cwd, root.scope.label].contains { $0.lowercased().contains(needle) }
    }
    var order: [Root] = []
    var buckets: [String: [Row]] = [:]
    var visible: [Row] = []
    var waiting: [Row] = []
    var running: [Row] = []
    var completed: [Row] = []
    var activityRoots: [Row.ID: Root] = [:]
    for row in rows {
      let session = row.session
      let cwd = session.projectCwd ?? session.cwd
      let source = Root(scope: row.scope, cwd: cwd, label: cwd.split(separator: "/").last.map(String.init) ?? cwd)
      let root = authorized[source.id] ?? source
      let matchesProject = matches(root)
      guard matchesProject || [session.label, session.cwd, session.providerId].contains(where: {
        $0.lowercased().contains(needle)
      }) else { continue }
      // The project name replaces its main thread only in Projects. A live
      // question still belongs in Activity, even if this is the only session.
      switch activity(row) {
      case .waiting: waiting.append(row)
      case .running: running.append(row)
      case .completed: completed.append(row)
      case nil: break
      }
      if session.projectMain == true {
        activityRoots[row.id] = root
        guard matchesProject else { continue }
      }
      if buckets[root.id] == nil { order.append(root); buckets[root.id] = [] }
      guard session.projectMain != true else { continue }
      visible.append(row)
      if session.pinnedAt == nil { buckets[root.id]?.append(row) }
    }
    for root in roots where buckets[root.id] == nil && matches(root) {
      order.append(root)
      buckets[root.id] = []
    }
    self.rows = visible
    self.activityRoots = activityRoots
    projects = order.map { Project(root: $0, sessions: buckets[$0.id] ?? []) }
    self.waiting = waiting
    self.running = running
    self.completed = completed
    pinned = self.rows.filter { $0.session.pinnedAt != nil }
      .sorted { ($0.session.pinnedAt ?? 0) > ($1.session.pinnedAt ?? 0) }
  }

  var hasSessions: Bool { !rows.isEmpty || !waiting.isEmpty || !running.isEmpty || !completed.isEmpty }
  var defaultTab: HomeTab { waiting.isEmpty && running.isEmpty ? .projects : .activity }

  func activityRoot(_ row: Row) -> Root? {
    let session = row.session
    guard session.projectMain == true, let id = session.conversationId, id == session.sessionId else { return nil }
    let target = G0Transport.ProjectChatTarget(rootId: id, conversationId: id)
    guard target.isValid, let project = activityRoots[row.id], project.scope == row.scope,
          project.cwd.utf8.elementsEqual(session.cwd.utf8) else { return nil }
    return Root(scope: row.scope, cwd: session.cwd, label: project.label, target: target)
  }
}

struct HomeSessions: View {
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Binding var expandedProjects: Set<String>
  let touching: Bool
  let canShowEmpty: Bool
  let drawerOpen: Bool
  let onOpen: (HomeSessionCatalog.Row) -> Void
  let onOpenProject: (HomeSessionCatalog.Root) -> Void
  let onNewTask: (ExecutionTargetScope, String?) -> Void
  let onRowAction: (HomeSessionCatalog.Row, SessionRowAction) -> Void
  let onOpenTool: (ToolKind) -> Void
  @SceneStorage("home-tab") private var selectedTab = ""
  @State private var defaultTab: HomeTab = .activity
  @State private var defaultResolved = false
  @Namespace private var tabUnderline
  @Namespace private var activityRows
  @Namespace private var projectRows
  @State private var displayed: HomeSessionCatalog?
  @State private var seenRows: Set<RemoteRunStore.SessionIdentity> = []
  @State private var initialEntranceFinished = false

  private var candidate: HomeSessionCatalog {
    let roots = targets.visibleScopes.flatMap { scope -> [HomeSessionCatalog.Root] in
      guard case let .loaded(projects) = targets.store(for: scope).projects else { return [] }
      return projects.map { .init(scope: scope, cwd: $0.path, label: $0.label) }
    }
    return HomeSessionCatalog(rows: targets.homeSessions, query: model.query, roots: roots) { row in
      let store = targets.store(for: row.scope)
      // A live run outranks any earlier ending: the same session must not sit in
      // 进行中 and 已完成 at once.
      if let native = row.session.externalSessionId, !native.isEmpty,
         let live = store.liveRun(providerId: row.session.providerId, cwd: row.session.cwd,
          externalSessionId: native, agentProfileId: row.session.agentProfileId) {
        return store.openLiveQuestion(live) != nil ? .waiting : .running
      }
      return row.session.turnOutcome == .completed ? .completed : nil
    }
  }
  private var catalog: HomeSessionCatalog { displayed ?? candidate }
  private var tab: HomeTab { HomeTab(rawValue: selectedTab) ?? defaultTab }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      tabs
      Group {
        switch tab {
        case .activity: activity
        case .projects: projects
        }
      }
      .transition(Motion.fade)
      .homeContentFade(trigger: tab, reduceMotion: reduceMotion)
      // Freshness lives once, in the drawer's footer, next to the settings entry.
    }
    .padding(.horizontal, 16).padding(.bottom, 16)
    .onAppear {
      displayed = candidate
      if selectedTab.isEmpty && model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        defaultTab = candidate.defaultTab
        defaultResolved = candidate.hasSessions
      }
    }
    .task { initialEntranceFinished = true }
    .task(id: drawerOpen && tab == .projects ? targets.visibleScopes : []) {
      guard drawerOpen, tab == .projects else { return }
      for scope in targets.visibleScopes {
        guard !Task.isCancelled else { return }
        let store = targets.store(for: scope)
        guard store.hasConnection, scope.isLocal || store.executionTargetAvailable else { continue }
        store.loadProjects()
        await store.projectsTask?.value
      }
    }
    .onChange(of: candidate) { _, next in
      if !touching { displayed = next; resolveDefault(next) }
    }
    .onChange(of: touching) { _, down in
      if !down { displayed = candidate; resolveDefault(candidate) }
    }
  }

  private func resolveDefault(_ next: HomeSessionCatalog) {
    // The first catalog may arrive after the view. Resolve once, never switch
    // tabs on later run-state changes, a search edit, or while a finger is down.
    guard selectedTab.isEmpty, !defaultResolved, next.hasSessions,
          model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    defaultTab = next.defaultTab
    defaultResolved = true
  }

  private var tabs: some View {
    HStack(spacing: 16) {
      ForEach(HomeTab.allCases) { item in
        Button {
          withAnimation(reduceMotion ? nil : Motion.animation(.tab, reduceMotion: false)) { selectedTab = item.rawValue }
        } label: {
          Text(item.label).font(Typography.rowTitle.weight(.medium))
            .foregroundStyle(tab == item ? Palette.fg : Palette.dim2)
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            .overlay(alignment: .bottom) {
              if tab == item {
                if reduceMotion {
                  Rectangle().fill(Palette.fg).frame(height: 2).transition(Motion.fade)
                } else {
                  Rectangle().fill(Palette.fg).frame(height: 2)
                    .matchedGeometryEffect(id: "home-tab-underline", in: tabUnderline)
                }
              }
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("home-tab-\(item.rawValue)")
        .accessibilityLabel("\(item.label)，标签页")
        .accessibilityValue(tab == item ? "已选" : "未选")
        .accessibilityAddTraits(tab == item ? .isSelected : [])
      }
      Spacer(minLength: 0)
    }
    .padding(.bottom, 12)
  }

  private var hasSearch: Bool { !model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  private var clearSearch: EmptyState.Action? {
    hasSearch ? .init(label: ConnectionCopy.clearSearch, perform: { model.query = "" }) : nil
  }

  private var activity: some View {
    LazyVStack(alignment: .leading, spacing: 0) {
      if canShowEmpty && catalog.waiting.isEmpty && catalog.running.isEmpty && catalog.completed.isEmpty {
        EmptyState(title: hasSearch ? ConnectionCopy.noActivityMatches(model.query) : ConnectionCopy.activityEmpty,
                   symbol: hasSearch ? nil : "checkmark", size: .card, action: clearSearch, announce: hasSearch)
          .padding(.vertical, 8)
      }
      activitySection(ConnectionCopy.homeNeedsReply, rows: catalog.waiting, state: .waiting)
      activitySection(ConnectionCopy.sectionRunning, rows: catalog.running, state: .running)
      activitySection(ConnectionCopy.sectionCompleted, rows: catalog.completed, state: .completed)
    }
    .animation(reduceMotion ? nil : Motion.animation(.reorder, reduceMotion: false), value: catalog.waiting.map(\.id))
    .animation(reduceMotion ? nil : Motion.animation(.reorder, reduceMotion: false), value: catalog.running.map(\.id))
    .animation(reduceMotion ? nil : Motion.animation(.reorder, reduceMotion: false), value: catalog.completed.map(\.id))
    .homeContentFade(trigger: catalog.waiting.map(\.id) + catalog.running.map(\.id) + catalog.completed.map(\.id),
                     reduceMotion: reduceMotion)
  }

  @ViewBuilder private func activitySection(_ title: String, rows: [HomeSessionCatalog.Row], state: HomeSessionCatalog.Activity) -> some View {
    if !rows.isEmpty {
      section(title, directory: state == .completed)
      ForEach(Array(rows.prefix(40).enumerated()), id: \.element.id) { index, row in
        Group {
          if row.session.projectMain == true {
            mainActivityRow(row, state: state)
          } else {
            sessionRow(row, index: index, activity: state != .completed, completed: state == .completed)
          }
        }.matchedGeometryEffect(id: row.id, in: activityRows, properties: reduceMotion ? [] : .position)
      }
      if rows.count > 40 {
        Text(ConnectionCopy.activityOverflow(rows.count - 40)).font(Typography.meta).foregroundStyle(Palette.dim)
          .padding(.vertical, 8)
      }
    }
  }

  private func mainActivityRow(_ row: HomeSessionCatalog.Row, state: HomeSessionCatalog.Activity) -> some View {
    let root = catalog.activityRoot(row)
    let name = root?.label ?? projectName(row.session.cwd)
    let status = state == .waiting ? ConnectionCopy.homeWaiting :
      state == .running ? ConnectionCopy.sectionRunning : ConnectionCopy.sectionCompleted
    return Button {
      if let root { onOpenProject(root) }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: Symbol.folder).foregroundStyle(Palette.dim2)
        VStack(alignment: .leading, spacing: 2) {
          Text(row.session.label.isEmpty ? name : row.session.label)
            .font(Typography.rowTitle).foregroundStyle(state == .completed ? Palette.dim : Palette.fg).lineLimit(1)
          Text(ConnectionCopy.activityProject(name, host: row.scope.label))
            .font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(1)
        }.frame(maxWidth: .infinity, alignment: .leading)
        if state == .running { RunningRing() }
        else if state == .waiting {
          Text(status).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.warnText)
        }
      }.frame(minHeight: 48).contentShape(Rectangle())
    }
    .buttonStyle(HomeRowButtonStyle())
    .disabled(root == nil)
    .accessibilityValue(status)
    .accessibilityHint(root == nil ? ConnectionCopy.noHostSession : ConnectionCopy.openProjectChat(name, host: row.scope.label))
  }

  private var projects: some View {
    LazyVStack(alignment: .leading, spacing: 0) {
      if !catalog.pinned.isEmpty {
        section(ConnectionCopy.sectionPinned, directory: true)
        ForEach(Array(catalog.pinned.enumerated()), id: \.element.id) { index, row in
          projectSessionRow(row, index: index, pinned: true)
        }
      }
      section(ConnectionCopy.tabProjects, directory: true)
      if canShowEmpty && catalog.rows.isEmpty && catalog.projects.isEmpty {
        EmptyState(title: hasSearch ? ConnectionCopy.noSessionMatches(model.query) : ConnectionCopy.noRecent,
                   symbol: hasSearch ? nil : Symbol.bubble, size: .card,
                   action: clearSearch ?? .init(label: ConnectionCopy.newSession, perform: { onNewTask(targets.newTaskScope, nil) }),
                   announce: hasSearch).padding(.vertical, 8)
      }
      ForEach(catalog.projects) { project in projectSection(project) }
      // No "new session" row here: the drawer header already has one, and each
      // project keeps its own `+` (which carries that project's cwd).
      section(ConnectionCopy.tabTools)
      LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
        ForEach(ToolKind.allCases) { kind in ToolRowView(kind: kind) { onOpenTool(kind) } }
      }
      Text(ConnectionCopy.toolsNote).font(Typography.meta).foregroundStyle(Palette.dim2).padding(.top, 10)
    }
    .animation(reduceMotion ? nil : Motion.animation(.reorder, reduceMotion: false), value: catalog.rows.map(\.id))
    .animation(reduceMotion ? nil : Motion.animation(.reorder, reduceMotion: false), value: catalog.pinned.map(\.id))
    .homeContentFade(trigger: catalog.rows.map(\.id) + catalog.pinned.map(\.id), reduceMotion: reduceMotion)
  }

  private func projectSessionRow(_ row: HomeSessionCatalog.Row, index: Int = 0, pinned: Bool = false, indent: CGFloat = 0) -> some View {
    sessionRow(row, index: index, pinned: pinned, indent: indent)
      // Pinned rows are excluded from project buckets, so each ID has one source.
      .matchedGeometryEffect(id: row.id, in: projectRows, properties: reduceMotion ? [] : .position)
      .transition(Motion.fade.animation(Motion.animation(.exit, reduceMotion: reduceMotion)))
  }

  private func projectSection(_ project: HomeSessionCatalog.Project) -> some View {
    let expanded = !project.sessions.isEmpty && expandedProjects.contains(project.id)
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 0) {
        Button {
          withAnimation(reduceMotion ? nil : Motion.animation(expanded ? .disclosureClose : .disclosureOpen, reduceMotion: false)) {
            if expanded { expandedProjects.remove(project.id) } else { expandedProjects.insert(project.id) }
          }
        } label: {
          Image(systemName: Symbol.chevron).font(Typography.meta)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .animation(reduceMotion ? nil : Motion.animation(.chevron, reduceMotion: false), value: expanded)
            .foregroundStyle(Palette.dim2).frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(HomeRowButtonStyle())
        .disabled(project.sessions.isEmpty)
        .accessibilityLabel(ConnectionCopy.projectDisclosure(project.label))
        .accessibilityValue(expanded ? ConnectionCopy.expanded : ConnectionCopy.collapsed)
        .accessibilityIdentifier("home-project-\(projectName(project.cwd))")
        Button { onOpenProject(project.root) } label: {
          HStack(spacing: 8) {
            Image(systemName: Symbol.folder).font(Typography.rowTitle)
            Text(project.label).font(Typography.headerTitle).foregroundStyle(Palette.fg).lineLimit(1)
            if targets.aggregatesHosts {
              Text(project.scope.label).font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(1)
            }
            Text(project.sessions.count, format: .number).font(Typography.meta)
            Spacer(minLength: 0)
          }
          .foregroundStyle(Palette.dim2).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(HomeRowButtonStyle())
        .accessibilityLabel(ConnectionCopy.openProjectChat(project.label, host: project.scope.label))
        .accessibilityIdentifier("home-project-main-\(projectName(project.cwd))")
        Button { onNewTask(project.scope, project.cwd) } label: {
          Image(systemName: Symbol.plus).font(Typography.rowTitle).foregroundStyle(Palette.dim)
            .frame(width: 44, height: 44)
        }.buttonStyle(HomeRowButtonStyle()).accessibilityLabel(ConnectionCopy.newTaskInProject(project.label))
      }
      if expanded {
        ForEach(project.sessions) { row in projectSessionRow(row, indent: 18) }
          .transition(Motion.fade)
      }
    }
    .homeContentFade(trigger: expanded, reduceMotion: reduceMotion)
  }

  private func sessionRow(_ row: HomeSessionCatalog.Row, index: Int = 0, activity: Bool = false,
                          completed: Bool = false, pinned: Bool = false, indent: CGFloat = 0) -> some View {
    SessionRowView(row: row, activityOnly: activity, completed: completed, showsProject: pinned,
                   onOpen: { onOpen(row) }, onAction: { onRowAction(row, $0) }, indent: indent)
      .listRowEntrance(index: index, enabled: !initialEntranceFinished && index < 10 && !seenRows.contains(row.id))
      .onAppear { seenRows.insert(row.id) }
  }

  private func section(_ title: String, directory: Bool = false) -> some View {
    HStack(spacing: 10) {
      Text(title).font(Typography.groupLabel).foregroundStyle(directory ? Palette.dim2 : Palette.fg)
      Rectangle().fill(directory ? Palette.border3 : Palette.border2).frame(height: 1)
    }.padding(.top, 12).padding(.bottom, 4)
  }
  private func projectName(_ cwd: String) -> String { cwd.split(separator: "/").last.map(String.init) ?? cwd }
}

private extension View {
  // Replace geometry immediately under Reduce Motion, then fade the replacement.
  // No shared layout transaction means surrounding rows never slide or resize.
  func homeContentFade<Value: Equatable>(trigger: Value, reduceMotion: Bool) -> some View {
    keyframeAnimator(initialValue: 1.0, trigger: trigger) { content, opacity in
      content.opacity(opacity)
    } keyframes: { _ in
      MoveKeyframe(reduceMotion ? 0 : 1)
      LinearKeyframe(1, duration: Motion.reducedDuration)
    }
  }
}

extension ToolKind {
  var symbol: String {
    switch self {
    case .analytics: return Symbol.chart
    case .llmPerformance: return Symbol.gaugeSpeed
    case .mcpTrust: return Symbol.plug
    }
  }
}

struct ToolRowView: View {
  let kind: ToolKind
  var available = true
  let onOpen: () -> Void
  var body: some View {
    Button(action: onOpen) {
      HStack(spacing: 9) {
        Image(systemName: kind.symbol).font(Typography.rowTitle).foregroundStyle(Palette.dim)
        VStack(alignment: .leading, spacing: 2) {
          Text(kind.title).font(Typography.rowTitle).foregroundStyle(available ? Palette.fg : Palette.dim)
          if !available { Text(ConnectionCopy.toolNotOnPhone).font(Typography.meta).foregroundStyle(Palette.dim2) }
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 44)
      .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3))
    }.buttonStyle(HomeRowButtonStyle()).disabled(!available)
  }
}
