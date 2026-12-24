import SwiftUI

// Read-only view of the result session a schedule run produced. The phone reads
// turns from the host (never a local copy); truncated items and older pages stay
// explicit.
struct FleetSessionView: View {
  let sessionKey: String
  let machineId: String?
  let title: String?

  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store

  private var key: FleetStore.SessionReadKey { .init(machineId: machineId, sessionKey: sessionKey) }
  private var state: FleetStore.SessionReadState { store.sessions[key] ?? FleetStore.SessionReadState() }
  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var loadKey: String { "\(scope.id)|\(machineId ?? "")|\(sessionKey)" }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: title ?? FleetCopy.resultSession, subtitle: "\(FleetCopy.resultSession) · \(sessionKey)")
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let failure = state.refreshFailure {
            FleetRefreshFailureBanner(failure: failure) {
              Task { await store.loadSession(sessionKey: sessionKey, machineId: machineId, keepVisible: true) }
            }
          }
          content
        }
        .padding(.top, 4).padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
      .refreshable { await store.loadSession(sessionKey: sessionKey, machineId: machineId, keepVisible: true) }
    }
    .background(Palette.main)
    .task(id: loadKey) {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      if store.machines.value == nil { await store.loadMachines() }
      await store.loadSession(sessionKey: sessionKey, machineId: machineId,
                              keepVisible: store.sessions[key]?.base.value != nil)
    }
  }

  @ViewBuilder private var content: some View {
    switch state.base {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingSession, count: 4, rowHeight: 84, icon: false, detail: true)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadSession(sessionKey: sessionKey, machineId: machineId) }
      }
      .padding(.horizontal, 16)
    case let .loaded(page):
      summary(page)
      if state.items.isEmpty {
        EmptyState(title: FleetCopy.sessionEmpty, detail: FleetCopy.sessionEmptyDetail,
                   symbol: "bubble.left", size: .card)
          .padding(.horizontal, 16)
      } else {
        if state.olderLoading || state.olderFailure != nil || state.olderHasMore {
          olderControl(page)
        }
        ForEach(state.items) { item in
          itemCard(item).padding(.horizontal, 16)
        }
      }
    }
  }

  private func summary(_ page: FleetSessionReadPage) -> some View {
    let session = page.session
    let machine = FleetPresentation.machineName(session.machineId ?? machineId, machines: machines)
    return FleetCard {
      Text(session.title ?? title ?? session.sessionKey)
        .font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
        .fixedSize(horizontal: false, vertical: true)
      FleetDetailRow(label: FleetCopy.machineSource, value: machine)
      if let provider = session.provider {
        FleetDetailRow(label: FleetCopy.provider, value: FleetPresentation.providerLabel(provider))
      }
      FleetDetailRow(label: FleetCopy.statusLabel, value: session.status)
      if let cwd = session.cwd {
        FleetDetailRow(label: FleetCopy.workspaceSection, value: cwd)
      }
      FleetDetailRow(label: FleetCopy.resultSession, value: session.sessionKey)
    }
    .padding(.horizontal, 16)
  }

  @ViewBuilder private func olderControl(_ page: FleetSessionReadPage) -> some View {
    if state.olderLoading {
      ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.vertical, 6)
    } else if let failure = state.olderFailure {
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadOlderSession(sessionKey: sessionKey, machineId: machineId) }
      }
      .padding(.horizontal, 16)
    } else if state.olderHasMore {
      Button {
        Task { await store.loadOlderSession(sessionKey: sessionKey, machineId: machineId) }
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "arrow.up").font(Typography.meta.weight(.semibold))
          Text(FleetCopy.loadEarlier).font(Typography.meta.weight(.semibold))
        }
        .foregroundStyle(Palette.accentText)
        .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("fleet-session-older")
      .padding(.horizontal, 16)
    }
  }

  private func itemCard(_ item: FleetSessionItem) -> some View {
    FleetCard {
      HStack(spacing: 6) {
        Text(FleetPresentation.sessionAuthor(item.author))
          .font(Typography.meta.weight(.semibold))
          .foregroundStyle(item.author == "user" ? Palette.accentText : Palette.fg)
        Text("#\(item.seq)").font(Typography.codeBlock).foregroundStyle(Palette.dim2)
        if let outcome = item.outcome, !outcome.isEmpty {
          Text(outcome).font(Typography.meta).foregroundStyle(Palette.dim2)
        }
        Spacer(minLength: 0)
      }
      if !item.text.isEmpty {
        Text(item.text).font(Typography.reply).foregroundStyle(Palette.fg)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      if item.textTruncated {
        Text(FleetCopy.sessionTruncated).font(Typography.meta).foregroundStyle(Palette.warnText)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
