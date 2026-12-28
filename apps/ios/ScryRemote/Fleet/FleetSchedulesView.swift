import SwiftUI

struct FleetEditorTarget: Identifiable {
  let id = UUID()
  let schedule: FleetSchedule?
}

// Schedules on the paired host: list, pause/resume, run now, edit, delete and
// open run history. Every change is a host write; the local list changes only
// after the host's reply, and an unconfirmed write is retried, never silently
// resent under a new request id.
struct FleetSchedulesView: View {
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store
  @State private var editorTarget: FleetEditorTarget?
  @State private var historySchedule: FleetSchedule?
  @State private var deleteTarget: FleetSchedule?
  #if DEBUG
  @State private var preview = FleetSchedulePreview()
  #endif

  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var hostLabel: String {
    if let relay = targets.selectedStore.hostLabel, !relay.isEmpty { return "\(scope.label) · \(relay)" }
    return scope.label
  }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var canCreate: Bool { store.schedules.value != nil && !store.isWriteBlocked }
  private var loadKey: String { "\(scope.id)|\(store.scheduleFilter.rawValue)" }

  private var scheduleClient: (any FleetTransport)? {
    #if DEBUG
    if let preview { return preview }
    #endif
    return targets.selectedStore.makeClient()
  }

  var body: some View {
    VStack(spacing: 0) {
      RemoteHeader(title: FleetCopy.schedulesTitle, subtitle: scope.label, backAction: { model.goBack() }) {
        HStack(spacing: 0) {
          bellButton
          PlainIcon(symbol: Symbol.plus, label: FleetCopy.newSchedule, disabled: !canCreate) {
            editorTarget = FleetEditorTarget(schedule: nil)
          }
          .accessibilityIdentifier("fleet-new-schedule")
        }
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          FleetNoticeBanner(store: store)
          FleetProvenanceLine(host: hostLabel)
          filterControl
          if let failure = store.schedulesRefreshFailure {
            FleetRefreshFailureBanner(failure: failure) {
              Task { await store.loadSchedules(keepVisible: true) }
            }
          }
          schedulesContent
        }
        .padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
      .refreshable { await store.loadSchedules(keepVisible: true) }
    }
    .background(Palette.main)
    .task(id: loadKey) {
      store.activate(scopeID: scope.id, client: scheduleClient)
      await store.loadSchedules()
    }
    .sheet(item: $editorTarget) { target in
      FleetEditorView(schedule: target.schedule)
        .presentationDetents([.large])
    }
    .sheet(item: $historySchedule) { schedule in
      FleetHistoryView(schedule: schedule)
        .presentationDetents([.large])
    }
    .confirmationDialog(FleetCopy.deleteScheduleTitle, isPresented: deletePresented, titleVisibility: .visible,
                        presenting: deleteTarget) { schedule in
      Button(FleetCopy.deleteConfirm, role: .destructive) {
        deleteTarget = nil
        Task { _ = await store.deleteSchedule(schedule) }
      }
      Button(FleetCopy.cancel, role: .cancel) { deleteTarget = nil }
    } message: { _ in
      Text(FleetCopy.deleteScheduleBody)
    }
  }

  private var deletePresented: Binding<Bool> {
    Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } })
  }

  private var bellButton: some View {
    Button { model.route = .notifications } label: {
      ZStack(alignment: .topTrailing) {
        Image(systemName: Symbol.bell).font(.system(size: 19))
          .foregroundStyle(Palette.fg)
        if let unread = store.confirmedUnread, unread > 0 {
          Text(FleetCopy.unreadCount(unread))
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(Palette.onAccent)
            .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15)
            .background(Palette.bad, in: Capsule())
            .offset(x: 6, y: -4)
        }
      }
      .frame(width: 44, height: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(bellAccessibilityLabel)
    .accessibilityIdentifier("fleet-open-notifications")
  }

  private var bellAccessibilityLabel: String {
    guard let unread = store.confirmedUnread, unread > 0 else { return FleetCopy.notificationsTitle }
    return "\(FleetCopy.notificationsTitle)，\(FleetCopy.unreadSummary(unread))"
  }

  private var filterControl: some View {
    Picker(FleetCopy.schedulesTitle, selection: Binding(get: { store.scheduleFilter },
                                                       set: { store.scheduleFilter = $0 })) {
      ForEach(FleetStore.ScheduleFilter.allCases) { filter in
        Text(filter.title).tag(filter)
      }
    }
    .pickerStyle(.segmented)
    .padding(.horizontal, 16)
    .accessibilityIdentifier("fleet-filter")
  }

  @ViewBuilder private var schedulesContent: some View {
    switch store.schedules {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingSchedules, count: 5, rowHeight: 108, detail: true)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadSchedules() }
      }
      .padding(.top, 8)
    case let .loaded(list):
      if list.isEmpty {
        emptyState
      } else {
        LazyVStack(spacing: 10) {
          ForEach(list) { schedule in
            FleetScheduleCard(
              schedule: schedule, machines: machines, store: store,
              onRun: { Task { _ = await store.runSchedule(schedule) } },
              onHistory: { historySchedule = schedule },
              onEdit: { editorTarget = FleetEditorTarget(schedule: schedule) },
              onToggle: {
                Task {
                  _ = await store.setScheduleState(schedule, state: schedule.state == .active ? .paused : .active)
                }
              },
              onDelete: { deleteTarget = schedule }
            )
          }
          pagination
        }
        .padding(.horizontal, 16)
      }
    }
  }

  private var emptyState: some View {
    EmptyState(
      title: store.scheduleFilter == .all ? FleetCopy.schedulesEmpty
        : FleetCopy.emptyFilteredSchedules(store.scheduleFilter.title),
      detail: store.scheduleFilter == .all ? FleetCopy.schedulesEmptyDetail : nil,
      symbol: "calendar.badge.clock", size: .page,
      action: store.scheduleFilter == .all
        ? .init(label: FleetCopy.newSchedule, primary: true, perform: {
          editorTarget = FleetEditorTarget(schedule: nil)
        })
        : nil
    )
  }

  @ViewBuilder private var pagination: some View {
    if store.schedulesLoadingMore {
      ProgressView().controlSize(.small).padding(.vertical, 8)
    } else if let failure = store.schedulesMoreFailure {
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadMoreSchedules() }
      }
    } else if store.schedulesNextCursor != nil {
      Button {
        Task { await store.loadMoreSchedules() }
      } label: {
        Text(FleetCopy.loadMore).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
    }
  }
}

private struct FleetScheduleCard: View {
  let schedule: FleetSchedule
  let machines: [FleetMachineSummary]
  let store: FleetStore
  let onRun: () -> Void
  let onHistory: () -> Void
  let onEdit: () -> Void
  let onToggle: () -> Void
  let onDelete: () -> Void

  private var draft: ScheduleDraft { schedule.draft }
  private var planLine: String {
    FleetPresentation.placement(draft.placement, strict: draft.strict) {
      FleetPresentation.machineName($0, machines: machines)
    }
  }
  private var nextLine: String {
    switch schedule.state {
    case .active:
      if let next = schedule.nextRunAt { return "下次运行 \(FleetPresentation.date(next))" }
      return "主机未返回下次运行时间"
    case .paused:
      return "已暂停，不会自动运行"
    case .completed:
      return "已完成"
    }
  }

  var body: some View {
    FleetCard {
      HStack(alignment: .top, spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          Text(schedule.name).font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
            .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
          Text(nextLine).font(Typography.meta).foregroundStyle(Palette.dim)
        }
        Spacer(minLength: 0)
        FleetStatusPill(text: FleetPresentation.state(schedule.state), tint: FleetTint.state(schedule.state))
      }
      VStack(alignment: .leading, spacing: 5) {
        detailLine("clock", FleetPresentation.trigger(draft.trigger))
        detailLine(Symbol.folder, FleetPresentation.workspace(draft.workspace))
        detailLine(Symbol.laptop, planLine)
        detailLine(Symbol.agent, FleetPresentation.models(draft.models))
        detailLine(Symbol.bell, FleetPresentation.notification(draft.notification))
        if !draft.dependsOn.isEmpty {
          detailLine("link", "\(FleetCopy.dependsOnLabel) \(draft.dependsOn.count)")
        }
      }
      Divider().overlay(Palette.border)
      HStack(spacing: 6) {
        FleetActionButton(title: FleetCopy.runNow, symbol: "play.fill", tint: Palette.accentText,
                          disabled: store.isWriteBlocked, action: onRun)
        FleetActionButton(title: FleetCopy.history, symbol: "clock.arrow.circlepath", action: onHistory)
        if schedule.canEdit {
          FleetActionButton(title: FleetCopy.edit, symbol: "pencil", disabled: store.isWriteBlocked, action: onEdit)
        }
        Spacer(minLength: 0)
        MoreMenu {
          if schedule.canEdit {
            Button { onToggle() } label: {
              Label(schedule.state == .active ? FleetCopy.pause : FleetCopy.resume,
                    systemImage: schedule.state == .active ? "pause" : "play")
            }
            .disabled(store.isWriteBlocked)
          }
          Button(role: .destructive) { onDelete() } label: {
            Label(FleetCopy.delete, systemImage: "trash")
          }
          .disabled(store.isWriteBlocked)
        }
        .accessibilityIdentifier("fleet-schedule-more-\(schedule.id)")
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("fleet-schedule-\(schedule.id)")
  }

  private func detailLine(_ symbol: String, _ text: String) -> some View {
    HStack(alignment: .top, spacing: 7) {
      Image(systemName: symbol).font(.system(size: 11, weight: .medium)).foregroundStyle(Palette.dim2)
        .frame(width: 14).padding(.top, 1).accessibilityHidden(true)
      Text(text).font(Typography.meta).foregroundStyle(Palette.dim)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
  }
}
