import SwiftUI
import RemoteTransport

struct SettingsView: View {
  @EnvironmentObject var model: AppModel
  @Environment(RemoteRunStore.self) var run
  @Environment(ExecutionTargetCoordinator.self) var targets
  @Environment(PushRegistrationController.self) private var push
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
          pushSection
        } header: {
          Text(PushCopy.sectionTitle)
        } footer: {
          Text(PushCopy.footer)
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
          .disabled(targets.hasPendingWork || targets.recoveryUnavailable || run.historyCacheClearing || model.destructiveUnpairInProgress)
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
        .disabled(model.destructiveUnpairInProgress)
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

  private var pushSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 12) {
        Image(systemName: "bell.badge").font(.system(size: 17)).frame(width: 22)
        VStack(alignment: .leading, spacing: 3) {
          Text(PushCopy.title(push.state)).font(.system(size: 14.5, weight: .medium))
          Text(PushCopy.detail(push.state)).font(.system(size: 11)).foregroundStyle(Palette.dim)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        if push.busy { ProgressView().controlSize(.mini) }
      }
      if let hostState = push.hostState {
        Text(PushCopy.hostLine(hostState)).font(.system(size: 11)).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !push.pendingRevocations.isEmpty {
        PushPendingRevocationNotice(entries: push.pendingRevocations.entries) { identity in
          push.acknowledgeManualMacRevoke(identity: identity)
        }
      }
      HStack(spacing: 10) {
        Button { Task { await push.enable() } } label: {
          Text(PushCopy.enable).font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Palette.onAccent)
            .padding(.horizontal, 14).frame(minHeight: 40)
            .background(Palette.accentFill, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(push.busy || push.isRegistered)
        .opacity(push.busy || push.isRegistered ? 0.45 : 1)
        .accessibilityIdentifier("push-enable")
        Button { Task { await push.disable() } } label: {
          Text(PushCopy.disable).font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Palette.fg)
            .padding(.horizontal, 14).frame(minHeight: 40)
            .background(Palette.panel3, in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(push.busy || !canDisablePush)
        .opacity(push.busy || !canDisablePush ? 0.45 : 1)
        .accessibilityIdentifier("push-disable")
      }
      Text(PushCopy.acceptedNote).font(.system(size: 11)).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.vertical, 4)
  }

  private var canDisablePush: Bool {
    push.isOptedIn || push.hostState?.registered == true || push.isRegistered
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

// Copy for the opt-in APNs section. `registered` means the host accepted and
// bound this device's token (an HTTP 200 acceptance), never that a notification
// was delivered to the phone.
private enum PushCopy {
  static let sectionTitle = "手机推送"
  static let enable = "启用推送"
  static let disable = "停用推送"
  static let acceptedNote = "“已登记”只表示主机接受了令牌登记；通知是否送达由 APNs 与系统决定，本页不证明送达。"
  static let footer = "启用真实 APNs 需要带推送能力与 entitlement 的签名构建；默认构建不包含推送 entitlement。令牌只在已配对连接上上传，不写入本机偏好设置。"

  static func title(_ state: PushRegistrationController.State) -> String {
    switch state {
    case .notPaired: return "手机推送 · 尚未配对"
    case .disabled: return "手机推送 · 未启用"
    case .hostDisabled: return "手机推送 · 主机未启用"
    case .requestingPermission: return "等待系统通知权限"
    case .awaitingToken: return "等待 APNs 令牌"
    case .registering: return "正在向主机登记令牌"
    case .registered: return "主机已接受本机注册"
    case .denied: return "系统通知权限被拒绝"
    case .unsupported: return "这台 Mac 暂不支持推送"
    case .failed: return "推送登记失败"
    }
  }

  static func detail(_ state: PushRegistrationController.State) -> String {
    switch state {
    case .notPaired:
      return "先在 Mac 的 Scry 中配对，再启用推送。"
    case .disabled:
      return "启用后，主机可经 APNs 发送固定摘要通知；令牌只在配对连接上上传。"
    case let .hostDisabled(reason):
      switch reason {
      case "not_configured": return "Mac 端尚未配置 APNs，管理员配置后再试。"
      case "invalid_config": return "Mac 端推送配置无效，请在 Mac 上修正。"
      case "identity_unavailable": return "Mac 端推送签名密钥不可用。"
      case "keychain_unavailable": return "Mac 端钥匙串不可用。"
      case "disabled": return "Mac 端已停用推送。"
      case .some(let other): return "主机未启用推送（\(other)）。"
      case nil: return "主机未启用推送。"
      }
    case .requestingPermission:
      return "已请求系统通知权限。"
    case .awaitingToken:
      return "已请求系统推送令牌，收到后会经已配对连接登记到主机。"
    case .registering:
      return "正在把 APNs 令牌登记到已配对的 Mac。"
    case .registered:
      return "主机已接受本机令牌登记（accepted），不代表通知已送达。"
    case .denied:
      return "请在系统设置中允许 Scry 发送通知后再试。"
    case .unsupported:
      return "请更新并完全重启 Mac 端的 Scry，再回到这里重试。"
    case let .failed(code):
      switch code {
      case "push_entitlement_missing": return "当前构建缺少推送 entitlement，请使用启用 APNs 的签名构建。"
      case "apns_registration_failed": return "APNs 注册失败，请检查网络与签名配置。"
      case "permission_request_failed": return "无法请求系统通知权限。"
      case "not_registered": return "主机返回了未登记状态，请重试。"
      case "device_not_authorized", "grant_expired", "grant_revoked": return "访问授权已失效，请重新配对。"
      default: return "主机或网络拒绝了登记（\(code)）。"
      }
    }
  }

  static func hostLine(_ state: G0Transport.FleetPushRegistrationState) -> String {
    let host = state.enabled ? "已启用" : "未启用"
    let binding = state.registered ? "本机已登记" : "本机未登记"
    if let reason = state.reason, !reason.isEmpty {
      return "主机状态：推送\(host)（\(reason)）· \(binding)"
    }
    return "主机状态：推送\(host) · \(binding)"
  }
}
