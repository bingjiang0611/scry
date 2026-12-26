import SwiftUI

// One schedule's run history. Each row shows the host's verdict, the machine
// that ran it (the source host), and the result session the phone can read.
struct FleetHistoryView: View {
  let schedule: FleetSchedule
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var sessionTarget: SessionTarget?
  @State private var stopTarget: FleetScheduleRun?

  struct SessionTarget: Identifiable {
    let id = UUID()
    let sessionKey: String
    let machineId: String?
    let title: String?
  }

  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var state: FleetStore.LoadState<FleetScheduleRunPage> { store.history[schedule.id] ?? .idle }
  private var loadKey: String { "\(scope.id)|\(schedule.id)" }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: schedule.name, subtitle: "\(FleetCopy.history) · \(FleetPresentation.trigger(schedule.draft.trigger))")
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          FleetNoticeBanner(store: store)
          summary
          if let failure = store.historyRefreshFailure[schedule.id] {
            FleetRefreshFailureBanner(failure: failure) {
              Task { await store.loadHistory(scheduleId: schedule.id, keepVisible: true) }
            }
          }
          historyContent
        }
        .padding(.top, 4).padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
      .refreshable { await store.loadHistory(scheduleId: schedule.id, keepVisible: true) }
    }
    .background(Palette.main)
    .task(id: loadKey) {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      if store.machines.value == nil { await store.loadMachines() }
      await store.loadHistory(scheduleId: schedule.id, keepVisible: store.history[schedule.id]?.value != nil)
    }
    .sheet(item: $sessionTarget) { target in
      FleetSessionView(sessionKey: target.sessionKey, machineId: target.machineId, title: target.title)
        .presentationDetents([.large])
    }
    .confirmationDialog(FleetCopy.stopRunTitle, isPresented: stopPresented, titleVisibility: .visible,
                        presenting: stopTarget) { run in
      Button(FleetCopy.stopRun, role: .destructive) {
        stopTarget = nil
        Task { _ = await store.stopRun(scheduleId: run.scheduleId, runId: run.id) }
      }
      Button(FleetCopy.cancel, role: .cancel) { stopTarget = nil }
    } message: { _ in
      Text(FleetCopy.stopRunBody)
    }
  }

  private var stopPresented: Binding<Bool> {
    Binding(get: { stopTarget != nil }, set: { if !$0 { stopTarget = nil } })
  }

  private var summary: some View {
    FleetCard {
      Text(schedule.name).font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
        .fixedSize(horizontal: false, vertical: true)
      FleetDetailRow(label: FleetCopy.triggerSection, value: FleetPresentation.trigger(schedule.draft.trigger))
      FleetDetailRow(label: FleetCopy.workspaceSection, value: FleetPresentation.workspace(schedule.draft.workspace))
      FleetDetailRow(label: FleetCopy.placementSection,
                     value: FleetPresentation.placement(schedule.draft.placement, strict: schedule.draft.strict) {
                       FleetPresentation.machineName($0, machines: machines)
                     })
      FleetDetailRow(label: FleetCopy.modelsSection, value: FleetPresentation.models(schedule.draft.models))
    }
    .padding(.horizontal, 16)
  }

  @ViewBuilder private var historyContent: some View {
    switch state {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingHistory, count: 4, rowHeight: 96, detail: true)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadHistory(scheduleId: schedule.id) }
      }
      .padding(.horizontal, 16)
    case let .loaded(page):
      if page.runs.isEmpty {
        EmptyState(title: FleetCopy.historyEmpty, detail: FleetCopy.historyEmptyDetail,
                   symbol: "clock.arrow.circlepath", size: .card)
          .padding(.horizontal, 16)
      } else {
        VStack(alignment: .leading, spacing: 10) {
          Text(FleetCopy.runsCount(page.total)).font(Typography.meta).foregroundStyle(Palette.dim2)
            .padding(.horizontal, 16)
          ForEach(page.runs) { run in
            FleetRunCard(
              run: run, machines: machines, store: store,
              onStop: { stopTarget = run },
              onOpenSession: {
                guard let sessionKey = run.sessionKey else { return }
                sessionTarget = SessionTarget(sessionKey: sessionKey, machineId: run.machineId, title: schedule.name)
              }
            )
            .padding(.horizontal, 16)
          }
          pagination
        }
      }
    }
  }

  @ViewBuilder private var pagination: some View {
    if store.historyLoadingMore.contains(schedule.id) {
      ProgressView().controlSize(.small).padding(.vertical, 8).frame(maxWidth: .infinity)
    } else if let failure = store.historyMoreFailure[schedule.id] {
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadMoreHistory(scheduleId: schedule.id) }
      }
    } else if store.historyNextCursor[schedule.id] != nil {
      Button {
        Task { await store.loadMoreHistory(scheduleId: schedule.id) }
      } label: {
        Text(FleetCopy.loadMore).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
    }
  }
}

struct FleetRunCard: View {
  let run: FleetScheduleRun
  let machines: [FleetMachineSummary]
  let store: FleetStore
  let onStop: () -> Void
  let onOpenSession: () -> Void

  private var status: FleetRunStatus { run.status }
  private var machineLine: String {
    let reason = FleetPresentation.machineReason(run.machineReason)
    guard let machineId = run.machineId else { return "\(FleetCopy.notRecorded) · \(reason)" }
    return "\(FleetPresentation.machineName(machineId, machines: machines)) · \(reason)"
  }

  var body: some View {
    FleetCard {
      HStack(alignment: .center, spacing: 8) {
        FleetStatusPill(text: FleetPresentation.runStatus(status), tint: FleetTint.run(status))
        Text(FleetPresentation.runTrigger(run.trigger)).font(Typography.meta).foregroundStyle(Palette.dim2)
        Spacer(minLength: 0)
        Text(FleetPresentation.date(run.startedAt ?? run.scheduledFor))
          .font(Typography.meta).foregroundStyle(Palette.dim)
      }
      VStack(alignment: .leading, spacing: 5) {
        FleetDetailRow(label: FleetCopy.machineSource, value: machineLine)
        if let model = run.model {
          FleetDetailRow(label: FleetCopy.modelTitle, value: FleetPresentation.modelChoice(model))
        }
        if run.scheduledFor > 0 {
          FleetDetailRow(label: FleetCopy.scheduledFor, value: FleetPresentation.date(run.scheduledFor))
        }
        if let started = run.startedAt {
          FleetDetailRow(label: FleetCopy.startedAt, value: FleetPresentation.date(started))
        }
        if let ended = run.confirmedEndedAt {
          FleetDetailRow(label: FleetCopy.endedAt, value: FleetPresentation.date(ended))
        }
        if let stopReason = FleetPresentation.stopReason(run.confirmedStopReason) {
          FleetDetailRow(label: FleetCopy.stopReasonLabel, value: stopReason)
        } else if run.stopPending {
          Text(FleetCopy.stopRequested).font(Typography.meta).foregroundStyle(Palette.warn)
        }
        if let dependency = run.dependencyRunId {
          FleetDetailRow(label: FleetCopy.dependencyNote, value: dependency)
        }
        if let queuedFrom = run.queuedFromRunId {
          FleetDetailRow(label: FleetCopy.queuedFromNote, value: queuedFrom)
        }
        if let error = run.error, !error.isEmpty {
          FleetDetailRow(label: FleetCopy.errorLabel, value: error)
        }
        if let sessionKey = run.sessionKey {
          FleetDetailRow(label: FleetCopy.resultSession, value: sessionKey)
        } else if status.isTerminal {
          Text(FleetCopy.noSession).font(Typography.meta).foregroundStyle(Palette.dim2)
        }
      }
      if status.isLive || run.sessionKey != nil {
        Divider().overlay(Palette.border)
        HStack(spacing: 8) {
          if status.isLive {
            FleetActionButton(title: FleetCopy.stopRun, symbol: "stop.fill", tint: Palette.bad,
                              disabled: store.isWriteBlocked, action: onStop)
              .accessibilityIdentifier("fleet-stop-\(run.id)")
          }
          if run.sessionKey != nil {
            FleetActionButton(title: FleetCopy.resultSessionOpen, symbol: Symbol.bubble, tint: Palette.accentText,
                              action: onOpenSession)
              .accessibilityIdentifier("fleet-open-session-\(run.id)")
          }
          Spacer(minLength: 0)
        }
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("fleet-run-\(run.id)")
  }
}
