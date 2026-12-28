import SwiftUI
import RemoteTransport

// Truthful UI state for the v5 Codex Refined interface. Connection, catalog,
// history and run state come only from the paired host; empty/unpaired/offline
// remain first-class UI states. The app must never display invented tasks, a
// green connected dot, Agent output or approvals merely to look complete.

// A host binding is only "connected" when a real, currently-live owner-device
// grant and successful transport exchange exist. A persisted grant alone is
// represented as offline until a request proves reachability.
enum HostLink: Equatable {
  case notPaired
  case pairing
  case offline(host: String)
  case connected(host: String)

  var host: String? {
    switch self {
    case .notPaired, .pairing: return nil
    case let .offline(host), let .connected(host): return host
    }
  }
  var isConnected: Bool { if case .connected = self { return true }; return false }
}

enum ToolKind: String, CaseIterable, Identifiable {
  case analytics, llmPerformance, mcpTrust
  var id: String { rawValue }
  var title: String {
    switch self {
    case .analytics: return ConnectionCopy.analyticsTitle
    case .llmPerformance: return ConnectionCopy.llmTitle
    case .mcpTrust: return ConnectionCopy.mcpTitle
    }
  }
  var panelKind: G0Transport.ToolPanelKind {
    switch self {
    case .analytics: return .analytics
    case .llmPerformance: return .llmPerformance
    case .mcpTrust: return .mcpTrust
    }
  }
}

enum Route: Hashable {
  case home, newSession, chat, pair, transcript, settings, toolPanel(ToolKind, ExecutionTargetScope), fleet, notifications
  case projectChat(ProjectChatRoute)
}

// The session the owner opened to READ its past conversation (read-only replay).
// Plain identity fields (no transport coupling); externalSessionId is required -
// a session with none is not yet resumable/readable and is not opened.
struct OpenedSession: Equatable {
  let providerId: String
  let agentProfileId: String?
  let cwd: String
  let externalSessionId: String
  let label: String
  let isActive: Bool
  let scope: ExecutionTargetScope?

  init(providerId: String, agentProfileId: String? = nil, cwd: String,
       externalSessionId: String, label: String, isActive: Bool = false,
       scope: ExecutionTargetScope? = nil) {
    self.providerId = providerId; self.agentProfileId = agentProfileId; self.cwd = cwd
    self.externalSessionId = externalSessionId; self.label = label; self.isActive = isActive; self.scope = scope
  }

  var identity: RemoteRunStore.SessionIdentity {
    .opened(providerId: providerId, agentProfileId: agentProfileId, cwd: cwd,
            externalSessionId: externalSessionId, scope: scope)
  }
}

// Honest pairing UI state. A fingerprint means the device PROVED possession and
// is waiting for the Mac operator to confirm; it is NOT paired yet. Only a
// host-issued grant flips to .paired. Failures keep the technical evidence for
// disclosure without making internal codes the primary instruction.
struct PairingFailure: Equatable {
  let message: String
  let technicalDetail: String?

  init(message: String, technicalDetail: String? = nil) {
    self.message = message
    self.technicalDetail = technicalDetail
  }
}

enum PairingUIState: Equatable {
  case idle
  case scanning
  case proving
  case awaitingConfirmation(fingerprint: String)
  case paired(deviceId: String)
  case failed(PairingFailure)
}

// Pairing network and credential side effects are injectable so the local
// commit/unpair serialization can be checked without real Keychain or relay.
@MainActor
struct PairingDependencies {
  var prove: @MainActor (PairingCode, String) async throws -> PairingProgress
  var refresh: @MainActor (PairingCode, String) async throws -> PairingProgress
  var saveGrantedCertificate: @MainActor (String) throws -> Void
  var clearCredentials: @MainActor () throws -> Void
  var resumeObservation: @MainActor (ExecutionTargetCoordinator) -> Void = { $0.foregrounded() }

  static let live = PairingDependencies(
    prove: { code, label in try await RemotePairingClient().prove(code: code, deviceLabel: label) },
    refresh: { code, label in try await RemotePairingClient().refresh(code: code, deviceLabel: label) },
    saveGrantedCertificate: { try RemotePairingClient().saveGrantedCertificate($0) },
    clearCredentials: { try RemoteKeychain().clearAll() }
  )
}

@MainActor
final class AppModel: ObservableObject {
  @Published var link: HostLink = .notPaired
  @Published var route: Route = .home
  @Published var query: String = ""
  @Published var pairing: PairingUIState = .idle
  @Published var openedSession: OpenedSession?
  @Published var readOnlyTranscript = false
  // The focused run's question sheet. App-level because questions belong to the
  // run; a screen's status strip reopens it after the user dismisses it.
  @Published var showRunQuestion = false

  // Opening another session leaves a run with a host receipt running on the
  // Mac (its status, questions and stop stay reachable via the live-run list).
  // Only an unacknowledged submission keeps the read-only browse fallback.
  func open(_ session: OpenedSession, run: RemoteRunStore) {
    let identity = session.identity
    readOnlyTranscript = run.hasUnresolvedRun && identity != run.activeSessionIdentity && !run.detachFocusedRun()
    openedSession = session
    route = .transcript
  }

  func openProjectChat(scope: ExecutionTargetScope, cwd: String, label: String,
                       target: G0Transport.ProjectChatTarget? = nil) {
    if targetCoordinator.targetScopes.contains(scope) { targetCoordinator.select(scope) }
    route = .projectChat(ProjectChatRoute(scope: scope, cwd: cwd, label: label, target: target))
  }

  func returnToRun(scope: ExecutionTargetScope) {
    let store = targetCoordinator.store(for: scope)
    if let session = store.activeSessionIdentity, let target = session.projectChat {
      openProjectChat(scope: scope, cwd: session.cwd, label: URL(fileURLWithPath: session.cwd).lastPathComponent,
                      target: target)
    } else {
      targetCoordinator.select(scope)
      route = .chat
    }
  }

  func answerPresentedQuestion(_ presented: RemoteRunStore.QuestionIdentity, owner: RemoteRunStore,
                               answers: [String: String], cancel: Bool = false) {
    let current = route == .newSession ? targetCoordinator.newTaskStore : targetCoordinator.selectedStore
    guard canShowWorkspace, owner === current, owner.focusedQuestionIdentity == presented else { return }
    owner.answerPendingQuestion(answers: answers, cancel: cancel)
  }
  // Drafts belong to a conversation, not to a disposable route view. They stay
  // in memory only; attachments are never written to plaintext preferences.
  enum DraftKey: Hashable {
    case newTask(ExecutionTargetScope)
    case conversation(RemoteRunStore.SessionIdentity)
    case project(ExecutionTargetScope, G0Transport.ProjectChatTarget)
  }
  private struct ScopedDraftKey: Hashable {
    let gatewayIdentity: String?
    let key: DraftKey
  }
  // A binding owns one buffer even when a photo picker outlives a session
  // rotation. The first buffer is editable. Other drafts stay separate until
  // the user switches, combines or sends one.
  private final class DraftBuffer {
    var value = ComposerDraft()
    var mergedInto: DraftBuffer?
    var detachedFrom: ScopedDraftKey?
    var current: DraftBuffer { mergedInto?.current ?? self }
  }
  private struct SubmittedDraft {
    weak var store: RemoteRunStore?
    let buffer: DraftBuffer
  }
  private var drafts: [ScopedDraftKey: [DraftBuffer]] = [:]
  private var draftMoves: [ScopedDraftKey: ScopedDraftKey] = [:]
  private var separateSends: [String: SubmittedDraft] = [:]
  private var draftGrant = UUID()

  // A routing update keeps the grant. A new certificate can replace it even
  // when all descriptor IDs match. Cancel while the old bindings can still
  // remove their reads, then fence any delayed callback from that grant.
  private func invalidateDraftGrant() {
    let buffers = drafts.values.flatMap { $0 } + separateSends.values.map { $0.buffer }
    for buffer in buffers {
      for read in buffer.current.value.photoReads.values { read.cancel() }
    }
    draftGrant = UUID()
  }

  private func scopedDraftKey(_ key: DraftKey) -> ScopedDraftKey {
    let gateway: String?
    switch key {
    case let .newTask(scope), let .project(scope, _): gateway = scope.gatewayIdentity
    case let .conversation(identity):
      if let target = identity.projectChat {
        return scopedDraftKey(.project(identity.scope ?? targetCoordinator.localScope, target))
      }
      // Legacy local session ids stay wire/cache compatible, but drafts and
      // pending imports must still be isolated when the paired grant changes.
      gateway = identity.gatewayIdentity ?? connections.load().map { RemoteHistoryCache.catalogKey(connection: $0) }
    }
    return ScopedDraftKey(gatewayIdentity: gateway, key: key)
  }

  func bindDraft(externalSessionId: String, to identity: RemoteRunStore.SessionIdentity) {
    guard identity.projectChat == nil else { return }
    let source = scopedDraftKey(.conversation(identity))
    let destination = scopedDraftKey(.conversation(identity.bound(to: externalSessionId)))
    guard source != destination, draftMoves[source] == nil else { return }
    objectWillChange.send()
    // Only provisional keys follow a move. Reopening a historical ID creates
    // a fresh buffer and cannot resolve to the successor's editable draft.
    for (key, owner) in draftMoves where owner == source { draftMoves[key] = destination }
    if identity.localId != nil { draftMoves[source] = destination }
    // Only the visible input follows the run. Earlier drafts parked at an
    // intermediate host ID stay there when the host rotates its ID again.
    guard let prior = drafts.removeValue(forKey: source), let moving = prior.first else { return }
    if prior.count > 1 { drafts[source] = Array(prior.dropFirst()) }
    showDraft(moving, at: destination)
  }

  private func showDraft(_ moving: DraftBuffer, at destination: ScopedDraftKey) {
    moving.detachedFrom = nil
    let combined = [moving] + (drafts[destination] ?? []).filter { $0 !== moving }
    let filled = combined.filter { !$0.value.isEmpty }
    let active = filled.first ?? moving
    // An empty buffer can still have a photo in flight. Only an explicit
    // merge may redirect its future writes to another draft.
    for empty in combined where empty !== active && empty.value.isEmpty { empty.detachedFrom = destination }
    drafts[destination] = filled.isEmpty ? [active] : filled
  }

  private func provisionalDraftKey(_ identity: RemoteRunStore.SessionIdentity) -> ScopedDraftKey? {
    guard identity.localId != nil, identity.externalSessionId == nil else { return nil }
    let key = scopedDraftKey(.conversation(identity))
    return draftMoves[key] == nil ? key : nil
  }

  private func activeBuffer(_ key: ScopedDraftKey) -> DraftBuffer {
    if let active = drafts[key]?.first { return active }
    let buffer = DraftBuffer()
    drafts[key] = [buffer]
    return buffer
  }

  func composerDraft(for key: DraftKey) -> Binding<ComposerDraft> {
    let origin = scopedDraftKey(key)
    return binding(to: activeBuffer(draftMoves[origin] ?? origin))
  }

  private func binding(to buffer: DraftBuffer) -> Binding<ComposerDraft> {
    let grant = draftGrant
    return Binding(get: { buffer.current.value }, set: { value in
      guard self.draftGrant == grant else { return }
      self.objectWillChange.send()
      let current = buffer.current
      current.value = value
      guard !value.isEmpty, let owner = current.detachedFrom else { return }
      current.detachedFrom = nil
      if self.drafts[owner]?.first?.value.isEmpty == false {
        self.drafts[owner]?.append(current)
      } else {
        self.showDraft(current, at: owner)
      }
    })
  }

  private func chatKey(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) -> DraftKey {
    let target = store.composerIdentity(for: page)
    return target.map(DraftKey.conversation) ?? .newTask(store.targetScope ?? targetCoordinator.localScope)
  }

  func chatDraft(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) -> Binding<ComposerDraft> {
    composerDraft(for: chatKey(for: page, from: store))
  }

  func draftChoices(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) -> (count: Int, issue: String?)? {
    let key = scopedDraftKey(chatKey(for: page, from: store))
    guard let buffers = drafts[key], buffers.count > 1 else { return nil }
    var candidate = buffers[0].value
    return (buffers.count, candidate.merge(buffers[1].value))
  }

  func switchDraft(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) {
    let key = scopedDraftKey(chatKey(for: page, from: store))
    guard var buffers = drafts[key], buffers.count > 1 else { return }
    objectWillChange.send()
    let current = buffers.removeFirst()
    if current.value.isEmpty { current.detachedFrom = key } else { buffers.append(current) }
    drafts[key] = buffers
  }

  func combineDrafts(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) {
    let key = scopedDraftKey(chatKey(for: page, from: store))
    guard var buffers = drafts[key], buffers.count > 1 else { return }
    var candidate = buffers[0].value
    guard candidate.merge(buffers[1].value) == nil else { return }
    objectWillChange.send()
    buffers[0].value = candidate
    let merged = buffers.remove(at: 1)
    merged.mergedInto = buffers[0]
    drafts[key] = buffers
  }

  func sendChatDraft(for page: RemoteRunStore.SessionIdentity?, from store: RemoteRunStore) -> Bool {
    guard store.composerBlockReason(for: page) == nil, let provider = store.chosenProvider else { return false }
    let key = chatKey(for: page, from: store)
    let origin = scopedDraftKey(key)
    let owner = draftMoves[origin] ?? origin
    let buffer = activeBuffer(owner)
    let message = buffer.value
    guard !message.isReadingPhotos else { return false }
    let payload = message.attachments.map(\.wireValue)
    let previousIntent = store.outbox.last?.intentId
    let accepted: Bool
    if let target = store.composerIdentity(for: page), target.projectChat != nil || target.externalSessionId != nil {
      accepted = store.submitFollowUp(prompt: message.text, to: target, attachments: payload)
    } else {
      guard page?.projectChat == nil else { return false }
      accepted = store.submit(prompt: message.text, providerId: provider.id, attachments: payload)
    }
    if accepted {
      objectWillChange.send()
      buffer.value = .init()
      buffer.detachedFrom = owner
      drafts[owner]?.removeFirst()
      // When a separate draft takes the front slot it must never become the
      // waiting input of this send. Keep the link only for outstanding intents.
      separateSends = separateSends.filter { id, sent in sent.store?.outbox.contains { $0.intentId == id } == true }
      if drafts[owner]?.isEmpty == false, let id = store.outbox.last?.intentId, id != previousIntent {
        separateSends[id] = SubmittedDraft(store: store, buffer: buffer)
      }
    }
    return accepted
  }

  func waitingDraft(intentId: String, from store: RemoteRunStore) -> Binding<ComposerDraft>? {
    guard store.canDiscardUncertainSend(intentId: intentId),
          let pending = store.outbox.first(where: { $0.intentId == intentId }) else { return nil }
    if let sent = separateSends[intentId], sent.store === store { return binding(to: sent.buffer) }
    return composerDraft(for: .conversation(pending.reopenedIdentity ?? pending.identity))
  }

  // Prepare the whole draft before releasing the durable outbox entry.
  // A first send has no host conversation yet. Keep any text typed while it
  // was pending reachable from the original target's new-task composer.
  func restoreUncertainSend(intentId: String, from store: RemoteRunStore) -> String? {
    guard store.canDiscardUncertainSend(intentId: intentId),
          let pending = store.outbox.first(where: { $0.intentId == intentId }) else {
      return ConnectionCopy.recoveryFailed
    }
    let key = pending.reopenedIdentity.map(DraftKey.conversation) ?? .newTask(store.targetScope ?? targetCoordinator.localScope)
    let destination = scopedDraftKey(key)
    let sent = separateSends[intentId]
    let separate = sent?.store === store ? sent?.buffer.current : nil
    let source = separate == nil ? provisionalDraftKey(pending.identity) : nil
    let buffer = separate ?? activeBuffer(destination)
    var candidate = buffer.value
    if let source, let prior = drafts[source]?.first, let issue = candidate.merge(prior.value) {
      return ConnectionCopy.recoveryOverflow(issue)
    }
    var original = ComposerDraft(text: pending.routing.prompt)
    for item in pending.routing.attachments {
      guard let data = Data(base64Encoded: item.dataBase64), data.count == item.size else {
        return ConnectionCopy.recoveryUnreadable
      }
      original.attachments.append(DraftAttachment(kind: item.kind == .image ? .image : .text,
        name: item.name, mimeType: item.mimeType, data: data))
    }
    if let issue = candidate.merge(original) { return ConnectionCopy.recoveryOverflow(issue) }
    guard store.discardUncertainSend(intentId: intentId) != nil else { return ConnectionCopy.recoveryFailed }
    objectWillChange.send()
    buffer.value = candidate
    if separate != nil {
      separateSends[intentId] = nil
      showDraft(buffer, at: destination)
    }
    if let source {
      drafts.removeValue(forKey: source)?.first?.mergedInto = buffer
      draftMoves[source] = destination
    }
    return nil
  }

  @Published private(set) var destructiveActionError: String?
  @Published private(set) var connectionObservation: RemoteRunStore.ConnectionObservation = .unverified
  @Published private(set) var connectionNotice: String?
  private var pairingTask: Task<Void, Never>?
  private var pairingAttempt = 0
  private var pairingGeneration = 0
  @Published private(set) var destructiveUnpairInProgress = false
  private let connections: RemoteConnectionStore
  private let pairingDependencies: PairingDependencies
  let targetCoordinator: ExecutionTargetCoordinator
  let push: PushRegistrationController
  let fleet = FleetStore()

  @Published private(set) var sessions: [Session] = []

  var canShowWorkspace: Bool {
    #if DEBUG
    if ProcessInfo.processInfo.arguments.contains("-uiPreview") { return true }
    #endif
    return hasConnection
  }

  // A persisted PUBLIC connection descriptor means this device already paired
  // (key + granted cert live in the Keychain); it does NOT need to scan a new QR.
  var hasConnection: Bool { connections.load() != nil }
  var connectionHost: String? { connections.load()?.relayHost }

  init(connections: RemoteConnectionStore = RemoteConnectionStore(), historyDisk: RemoteHistoryCache = RemoteHistoryCache(),
       stateDirectory: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent("ScryRemote", isDirectory: true),
       push: PushRegistrationController? = nil, pairingDependencies: PairingDependencies? = nil) {
    self.connections = connections
    self.pairingDependencies = pairingDependencies ?? .live
    self.push = push ?? PushRegistrationController.shared
    self.targetCoordinator = ExecutionTargetCoordinator(connections: connections, historyDisk: historyDisk, stateDirectory: stateDirectory)
    self.targetCoordinator.onSessionAssigned = { [weak self] previous, external in
      self?.bindDraft(externalSessionId: external, to: previous)
    }
    if let host = connections.load()?.relayHost { link = .offline(host: host) }
  }

  // A green link requires a successful transport exchange. Host business errors
  // (including revocation/unavailable) remain visibly paired but never become
  // connected; their exact code stays available in this projection.
  func markReachable(_ ok: Bool) {
    guard let host = connectionHost else { return }
    link = ok ? .connected(host: host) : .offline(host: host)
    if ok { connectionObservation = .reachable; connectionNotice = nil }
    else if connectionObservation == .unverified { connectionObservation = .transportFailure }
  }

  func markObservation(_ observation: RemoteRunStore.ConnectionObservation) {
    connectionObservation = observation
    guard let host = connectionHost else { return }
    switch observation {
    case .reachable:
      link = .connected(host: host); connectionNotice = nil
    case .transportFailure:
      link = .offline(host: host); connectionNotice = "未收到主机响应，传输状态未知。"
    case .unverified:
      link = .offline(host: host)
      connectionNotice = nil
    case let .hostReply(code):
      // A valid authenticated reply proves transport reachability. Snapshot,
      // capacity and unavailable errors must not erase an already-proven green
      // link; revoked grants are the explicit exception.
      if Self.isRevocation(code) { link = .offline(host: host) }
      connectionNotice = "主机已响应，但本次操作不可用（\(code)）。"
    case let .protocolFailure(code):
      link = .offline(host: host)
      connectionNotice = "主机已响应，但协议不匹配（\(code)）。请更新并完全退出后重新打开 Mac。"
    }
  }

  private static func isRevocation(_ code: String) -> Bool {
    ["device_not_authorized", "grant_expired", "grant_revoked"].contains(code)
  }

  func statusText() -> String {
    switch link {
    case .notPaired: return "未连接 · 请在 Mac 上配对"
    case .pairing: return "配对中 · 等待 Mac 确认"
    case .offline:
      switch connectionObservation {
      case let .hostReply(code): return "已配对 · 主机已响应（\(code)）"
      case let .protocolFailure(code): return "已配对 · 协议不匹配（\(code)）"
      case .transportFailure: return "已配对 · 传输失败"
      default: return "已配对 · 尚未验证可达"
      }
    case .connected: return "已连接 · 主机可达"
    }
  }

  #if DEBUG
  // DEBUG-only visual verification harness driven by launch arguments. It can
  // pair with `RemoteRunStore`'s explicit `-uiMockData` fixtures for UI review.
  // It is NOT real authentication or a real host grant and is compiled out of
  // Release builds.
  func applyUIPreviewArguments(runStore: RemoteRunStore) {
    let args = ProcessInfo.processInfo.arguments
    guard args.contains("-uiPreview") else { return }
    link = args.contains("-connected") ? .connected(host: "Studio Mac") : .notPaired
    if let index = args.firstIndex(of: "-route"), index + 1 < args.count {
      switch args[index + 1] {
      case "home": route = .home
      case "new": route = .newSession
      case "chat": route = .chat
      case "pair": route = .pair
      case "settings": route = .settings
      case "transcript": route = .transcript
      case "fleet": route = .fleet
      case "notifications": route = .notifications
      default: break
      }
    }
    if args.contains("-uiMockData") {
      openedSession = OpenedSession(providerId: "codex", cwd: "/Users/demo/Projects/scry",
                                    externalSessionId: "codex-pinned-1",
                                    label: "重构远程会话列表并统一信息层级")
    }
    // DEBUG-only real-transport harness for an attached physical device. This
    // bypasses only the camera gesture; PairingCode parsing, key possession,
    // relay WSS, inner mTLS and Mac confirmation all remain production paths.
    if let index = args.firstIndex(of: "-pairCode"), index + 1 < args.count {
      route = .pair
      beginPair(scanned: args[index + 1], runStore: runStore)
    }
  }
  #endif

  func beginPair(scanned: String, runStore: RemoteRunStore) {
    guard !destructiveUnpairInProgress else {
      pairing = .failed(.init(message: ConnectionCopy.pairingUnavailableWhileUnpairing)); return
    }
    guard !targetCoordinator.recoveryUnavailable else {
      pairing = .failed(.init(message: ConnectionCopy.targetRecoveryUnavailable)); return
    }
    guard !targetCoordinator.hasPendingWork, !runStore.hasUnsentMessages, !runStore.hasUnresolvedRun else {
      pairing = .failed(.init(message: RemoteRunStore.ConnectionReplacementError.pendingWork.localizedDescription))
      return
    }
    pairingTask?.cancel()
    pairingAttempt += 1
    let attempt = pairingAttempt
    let code: PairingCode
    do { code = try PairingCode.parse(scanned) }
    catch { pairing = .failed(Self.pairingCodeFailure(error)); return }
    pairing = .proving
    link = .pairing
    route = .pair // Keep the grant receipt visible when QR-only onboarding unlocks the workspace.
    let label = RemoteDeviceModel.currentLabel
    pairingTask = Task { @MainActor [weak self] in
      guard let self, self.isCurrentPairingAttempt(attempt) else { return }
      do {
        var progress = try await self.pairingDependencies.prove(code, label)
        // Poll across the operator's confirmation window; the pairing code TTL
        // (~2 min) bounds this, and prove() is idempotent for the same key.
        for _ in 0..<90 {
          guard self.isCurrentPairingAttempt(attempt) else { return }
          switch progress {
          case let .awaitingConfirmation(fingerprint):
            self.setPairing(.awaitingConfirmation(fingerprint: fingerprint))
            try await Task.sleep(nanoseconds: 2_000_000_000)
            guard self.isCurrentPairingAttempt(attempt) else { return }
            progress = try await self.pairingDependencies.refresh(code, label)
          case let .paired(deviceId, certificatePEM):
            // Persist the PUBLIC connection descriptor so run operations can reach
            // the same host again without a fresh QR (key + cert stay in Keychain).
            let connection = RemoteConnection(relayHost: code.relayHost, relayPort: code.relayPort,
              relayTLS: code.relayTLS.rawValue, hostId: code.hostId, anchorPEM: code.anchorPEM, deviceId: deviceId)
            try self.setPaired(deviceId: deviceId, host: code.relayHost, connection: connection,
                               runStore: runStore, change: .newGrant,
                               certificatePEM: certificatePEM, attempt: attempt)
            return
          case let .denied(reason):
            // A host may already know this device key while its public relay
            // coordinates changed (for example, LAN -> official WSS). If the
            // existing grant pins the exact same host identity and CA, retain
            // that grant and update routing only; no secret/key material changes
            // and no new grant or authorization is created.
            if reason == "device_key_already_registered",
               let existing = self.connections.load(),
               existing.hostId == code.hostId,
               existing.anchorPEM == code.anchorPEM {
              let migrated = RemoteConnection(relayHost: code.relayHost, relayPort: code.relayPort,
                relayTLS: code.relayTLS.rawValue, hostId: existing.hostId,
                anchorPEM: existing.anchorPEM, deviceId: existing.deviceId)
              try self.setPaired(deviceId: existing.deviceId, host: code.relayHost, connection: migrated,
                                 runStore: runStore, change: .routingOnly,
                                 certificatePEM: nil, attempt: attempt)
              return
            }
            self.setPairing(.failed(Self.pairingDeniedFailure(reason)))
            return
          case let .revoked(deviceId):
            self.setPairing(.failed(.init(message: ConnectionCopy.pairingRevoked,
                                          technicalDetail: "deviceId=\(deviceId)")))
            return
          }
        }
        guard self.isCurrentPairingAttempt(attempt) else { return }
        self.setPairing(.failed(.init(message: ConnectionCopy.pairingTimeout)))
      } catch {
        guard self.isCurrentPairingAttempt(attempt) else { return }
        self.setPairing(.failed(.init(message: ConnectionCopy.pairingConnectionFailed,
                                       technicalDetail: String(reflecting: error))))
      }
    }
  }

  private func isCurrentPairingAttempt(_ attempt: Int) -> Bool {
    attempt == pairingAttempt && !destructiveUnpairInProgress && !Task.isCancelled
  }

  private static func pairingCodeFailure(_ error: Error) -> PairingFailure {
    let message: String
    switch error as? PairingCode.ParseError {
    case .badPrefix: message = ConnectionCopy.pairingCodeWrongApp
    case .badBase64, .badJSON, .invalidField: message = ConnectionCopy.pairingCodeInvalid
    case nil: message = ConnectionCopy.pairingCodeInvalid
    }
    return .init(message: message, technicalDetail: String(describing: error))
  }

  private static func pairingDeniedFailure(_ code: String) -> PairingFailure {
    let message: String
    switch code {
    case "pairing_expired", "pairing_not_active", "unknown_pairing", "invalid_pairing_proof":
      message = ConnectionCopy.pairingCodeExpired
    case "device_key_already_registered":
      message = ConnectionCopy.pairingAlreadyRegistered
    case "pairing_candidate_changed", "device_proof_required", "channel_key_mismatch":
      message = ConnectionCopy.pairingProofChanged
    default:
      message = ConnectionCopy.pairingDenied
    }
    return .init(message: message, technicalDetail: code)
  }

  private func setPairing(_ state: PairingUIState) {
    pairing = state
    if case .failed = state {
      link = connectionHost.map { .offline(host: $0) } ?? .notPaired
    }
  }
  // Local pairing commit is synchronous on the main actor. It is checked
  // against the active attempt and unpair gate before any credential or
  // descriptor write so a canceled/unpaired attempt cannot leave partial state.
  private func setPaired(deviceId: String, host: String, connection: RemoteConnection, runStore: RemoteRunStore,
                         change: G0Transport.FleetPushPairingChange, certificatePEM: String?,
                         attempt: Int) throws {
    guard isCurrentPairingAttempt(attempt) else { return }
    // A rejection here (pending work or unavailable recovery) must happen before
    // writing a new grant certificate or replacing the old connection.
    try targetCoordinator.prepareConnectionReplacement(connection)
    if let certificatePEM { try pairingDependencies.saveGrantedCertificate(certificatePEM) }
    if change == .newGrant { invalidateDraftGrant() }
    connections.save(connection)
    pairingGeneration += 1
    targetCoordinator.connectionChanged()
    push.connectionChanged(change)
    openedSession = nil
    readOnlyTranscript = false
    showRunQuestion = false
    connectionObservation = .unverified
    connectionNotice = nil
    // Re-pairing keeps canShowWorkspace true, so RootView's pairing-change
    // observer will not restart the feed cleared with the previous grant.
    pairingDependencies.resumeObservation(targetCoordinator)
    pairing = .paired(deviceId: deviceId)
    // A live grant now exists and the run channel is wired (RemoteRunClient). We
    // show an honest offline-but-paired link (reachability is only learned by an
    // actual run, never faked) and, critically, LEAVE the pairing screen: a
    // successful grant must not be a dead end. Briefly hold on "已配对" so the
    // success is visible, then land on the new-session picker.
    link = .offline(host: host)
    Task { [weak self] in
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      guard let self else { return }
      await MainActor.run {
        if case .paired = self.pairing {
          self.pairing = .idle
          if self.targetCoordinator.beginNewTask() { self.route = .newSession }
        }
      }
    }
  }

  func cancelPairing() {
    pairingAttempt += 1
    pairingTask?.cancel()
    pairingTask = nil
    pairing = .idle
    if case .pairing = link { link = connectionHost.map { .offline(host: $0) } ?? .notPaired }
  }

  var canGoBack: Bool { canShowWorkspace && route != .home }

  func goBack() {
    guard canGoBack else { return }
    if route == .pair { cancelPairing() }
    if case let .projectChat(location) = route, let parent = location.parent {
      route = .projectChat(parent)
      return
    }
    route = .home
  }

  // Clear downloaded private history before removing its grant. Push revocation
  // uses the still-present grant first and is bounded so an offline host cannot
  // trap local unpair. If local cleanup fails, keep the credentials and report
  // the partial push change instead of claiming an untouched pair or success.
  func destructiveUnpair(runStore: RemoteRunStore) async {
    guard !destructiveUnpairInProgress else { return }
    destructiveUnpairInProgress = true
    defer { destructiveUnpairInProgress = false }
    destructiveActionError = nil
    // Serialize local pairing commit against cleanup: invalidate and cancel any
    // in-flight attempt before the first await. A late pairing reply must not
    // write credentials or replace the connection while this unpair is running.
    cancelPairing()
    // Best-effort push revocation uses the still-present grant; local unpair
    // must not be blocked by an unreachable host. An unconfirmed result is
    // persisted as non-sensitive pending state and shown on the unpaired screen.
    let generation = pairingGeneration
    let connectionBeforeRevoke = connections.load()
    let pushRevocation = await push.revokeBeforeUnpair()
    // A re-pair while revocation was in flight owns the new credentials; do
    // not clear them with the old pairing's stale unpair result.
    guard pairingGeneration == generation, connections.load() == connectionBeforeRevoke else { return }
    do {
      try await targetCoordinator.clearAllState()
      // clearAllState is async; re-check before removing credentials that a
      // newer pairing may now own.
      guard pairingGeneration == generation, connections.load() == connectionBeforeRevoke else { return }
      try pairingDependencies.clearCredentials()
    } catch {
      guard pairingGeneration == generation, connections.load() == connectionBeforeRevoke else { return }
      destructiveActionError = ConnectionCopy.clearPairingLocalFailure("\(error)", pushRevocation: pushRevocation)
      return
    }
    invalidateDraftGrant()
    connections.clear()
    pairingGeneration += 1
    targetCoordinator.connectionChanged()
    push.resetForUnpair()
    fleet.resetForUnpair()
    pairing = .idle; link = .notPaired; connectionObservation = .unverified; connectionNotice = nil; route = .home
    query = ""; sessions = []; drafts = [:]; draftMoves = [:]; separateSends = [:]
  }

}

struct Session: Identifiable, Hashable {
  let id: String
  let title: String
  let provider: String
  let model: String
}
