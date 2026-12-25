import SwiftUI

struct SettingsView: View {
  @EnvironmentObject var model: AppModel
  @Environment(RemoteRunStore.self) var run
  @Environment(ExecutionTargetCoordinator.self) var targets
  @State private var confirmUnpair = false
  @State private var cacheNotice: String?
  @State private var showArchived = false
  @State private var showConnection = false
  @State private var retryingConnection = false

  var body: some View {
    VStack(spacing: 0) {
      RemoteHeader(title: ConnectionCopy.settings, backAction: { model.goBack() }) {
        Color.clear.frame(width: 44, height: 44)
      }
      List {
        Section(ConnectionCopy.connectionSection) {
          settingRow(Symbol.laptop, ConnectionCopy.pairedMac, model.statusText(),
                     trailing: connectionStatusColor) {
            if model.hasConnection { showConnection = true } else { model.route = .pair }
          }
        }
        .listRowBackground(Palette.panel2)

        Section {
          VStack(alignment: .leading, spacing: 4) {
            Label(ConnectionCopy.localHistoryCache, systemImage: "internaldrive")
              .font(.system(size: 14.5, weight: .medium))
            Text(ConnectionCopy.localHistoryCacheSummary).font(.system(size: 11)).foregroundStyle(Palette.dim)
          }
          .padding(.vertical, 5)
          Button(run.historyCacheClearing ? ConnectionCopy.clearingHistoryCache : ConnectionCopy.clearHistoryCache) {
            Task {
              do {
                try await run.clearHistoryCache()
                cacheNotice = ConnectionCopy.historyCacheCleared
              } catch {
                cacheNotice = ConnectionCopy.historyCacheClearFailed(error.localizedDescription)
              }
            }
          }
          .disabled(run.historyCacheClearing).frame(minHeight: 44)
          if let cacheNotice {
            Text(cacheNotice).font(.caption).foregroundStyle(Palette.dim)
          }
        } header: {
          Text(ConnectionCopy.localDataSection)
        } footer: {
          Text(ConnectionCopy.localHistoryCachePolicy)
        }
        .listRowBackground(Palette.panel2)

        Section {
          Button {
            showArchived = true
            Task { _ = await run.refreshArchived() }
          } label: {
            HStack(spacing: 12) {
              Image(systemName: Symbol.archive).font(.system(size: 17)).frame(width: 22)
              VStack(alignment: .leading, spacing: 3) {
                Text(ConnectionCopy.archivedSessions).font(.system(size: 14.5, weight: .medium))
                Text(ConnectionCopy.archivedSessionsDetail).font(.system(size: 11)).foregroundStyle(Palette.dim)
              }
              Spacer(minLength: 8)
              Image(systemName: Symbol.chevron).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.dim2)
            }
            .padding(.vertical, 4).frame(minHeight: 52).contentShape(Rectangle())
          }
          .buttonStyle(.plain).disabled(!run.hasConnection)
        } header: {
          Text(ConnectionCopy.tabRecent)
        } footer: {
          Text(ConnectionCopy.archivedPolicy)
        }
        .listRowBackground(Palette.panel2)

        Section(ConnectionCopy.securitySection) {
          settingRow(Symbol.link, ConnectionCopy.repairPairing, ConnectionCopy.repairPairingDetail) {
            model.route = .pair
          }
          if let error = model.destructiveActionError {
            Label(error, systemImage: "exclamationmark.circle")
              .font(.system(size: 12)).foregroundStyle(Palette.warnText)
          }
          Button(role: .destructive) { confirmUnpair = true } label: {
            Text(ConnectionCopy.clearLocalPairing)
              .font(.system(size: 14, weight: .medium)).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          }
          .disabled(targets.hasPendingWork || targets.recoveryUnavailable || run.historyCacheClearing)
          if targets.recoveryUnavailable {
            Text(ConnectionCopy.targetRecoveryUnavailable).font(.caption).foregroundStyle(Palette.dim)
          } else if targets.hasPendingWork {
            Text(ConnectionCopy.pendingBeforeUnpair).font(.caption).foregroundStyle(Palette.dim)
          }
        }
        .listRowBackground(Palette.panel2)
      }
      .listStyle(.insetGrouped)
      .scrollContentBackground(.hidden)
      .listSectionSpacing(20)
      .tint(Palette.accent)
    }
    .background(Palette.main)
    .sheet(isPresented: $showArchived) { ArchivedSessionsView().environment(run) }
    .sheet(isPresented: $showConnection) { connectionSheet }
    .confirmationDialog(ConnectionCopy.clearPairingTitle, isPresented: $confirmUnpair, titleVisibility: .visible) {
      Button(ConnectionCopy.clearPairingAction, role: .destructive) { Task { await model.destructiveUnpair(runStore: run) } }
      Button(ConnectionCopy.cancel, role: .cancel) {}
    } message: {
      Text(ConnectionCopy.clearPairingMessage)
    }
  }

  private var connectionStatusColor: Color {
    switch model.link {
    case .connected: return Palette.ok
    case .pairing: return Palette.warn
    case .offline:
      if case .transportFailure = model.connectionObservation { return Palette.bad }
      return Palette.warn
    case .notPaired: return Palette.dim2
    }
  }

  // Connection details stay inside a sheet so dismissing returns to Settings;
  // re-pairing is a separate, explicit action rather than the default tap.
  private var connectionSheet: some View {
    NavigationStack {
      List {
        Section(ConnectionCopy.connectionStatus) {
          HStack(spacing: 10) {
            Circle().fill(connectionStatusColor).frame(width: 8, height: 8).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
              Text(ConnectionCopy.pairedMac).font(.system(size: 14.5, weight: .medium))
              Text(model.statusText()).font(.system(size: 11)).foregroundStyle(Palette.dim)
            }
          }
          .padding(.vertical, 4)
          if let host = model.connectionHost {
            LabeledContent(SheetCopy.host, value: host)
          }
          if let notice = model.connectionNotice {
            Text(notice).font(.system(size: 12)).foregroundStyle(Palette.warnText)
          }
          Text(ConnectionCopy.connectionStatusDetail).font(.caption).foregroundStyle(Palette.dim)
          Text(ConnectionCopy.connectionSheetNote).font(.caption).foregroundStyle(Palette.dim2)
        }
        Section {
          Button {
            guard !retryingConnection else { return }
            retryingConnection = true
            Task { @MainActor in
              let local = targets.localStore
              _ = await local.refreshSessions()
              if let reachable = local.reachable {
                model.markReachable(reachable)
              }
              model.markObservation(local.connectionObservation)
              retryingConnection = false
            }
          } label: {
            HStack(spacing: 8) {
              if retryingConnection { ProgressView().controlSize(.small) }
              Text(retryingConnection ? ConnectionCopy.retryingConnection : ConnectionCopy.retryConnection)
                .font(.system(size: 14.5, weight: .medium))
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          }
          .disabled(retryingConnection)
          Text(ConnectionCopy.connectionRetryDetail).font(.caption).foregroundStyle(Palette.dim)
        }
        Section {
          Button(ConnectionCopy.changePairing) {
            showConnection = false
            model.route = .pair
          }
          .font(.system(size: 14.5, weight: .medium)).frame(minHeight: 44)
        }
      }
      .listStyle(.insetGrouped)
      .scrollContentBackground(.hidden)
      .background(Palette.main)
      .navigationTitle(ConnectionCopy.connectionStatus)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(SheetCopy.close) { showConnection = false }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func settingRow(_ symbol: String, _ title: String, _ detail: String, trailing: Color? = nil,
                          action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol).font(.system(size: 17)).frame(width: 22)
        VStack(alignment: .leading, spacing: 3) {
          Text(title).font(.system(size: 14.5, weight: .medium))
          Text(detail).font(.system(size: 11)).foregroundStyle(Palette.dim).lineLimit(3)
        }
        Spacer(minLength: 8)
        if let trailing { Circle().fill(trailing).frame(width: 7, height: 7) }
        Image(systemName: Symbol.chevron).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.dim2)
      }
      .padding(.vertical, 4).frame(minHeight: 52).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
