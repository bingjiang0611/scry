import CryptoKit
import Foundation
import RemoteTransport

extension RemoteRunStore {
  var modelOptions: [G0Transport.RunModelOption] { chosenProvider?.models ?? [] }
  var providerControlsNotice: String? {
    if providerControlsLoading { return ConnectionCopy.providerControlsLoading }
    if let providerControlsError { return providerControlsError }
    if requiresPermissionChoice { return ConnectionCopy.permissionRequired }
    if let restoredControlsError { return restoredControlsError }
    if providerDiscoverySupported == false { return ConnectionCopy.legacyProviderControls }
    return controlsReady ? ConnectionCopy.providerControlsObserved(chosenProvider?.observedAt) : nil
  }
  var effortOptions: [G0Transport.RunControlOption] {
    if let chosenModelId, let model = modelOptions.first(where: { $0.selectionId == chosenModelId }) {
      return model.efforts ?? []
    }
    return chosenProvider?.efforts ?? []
  }
  // The host marks an owner-configured mode as the default. A Provider merely
  // listing full access, even as its only mode, does not make it a default.
  static func defaultPermission(for provider: G0Transport.RunProviderRef) -> String? {
    guard let options = provider.permissions else { return "default" }
    return options.first(where: { $0.isDefault == true })?.id ?? options.first(where: { $0.id == "default" })?.id
  }

  var permissionOptions: [G0Transport.RunControlOption] {
    guard let provider = chosenProvider else { return [] }
    if let options = provider.permissions { return options }
    // A legacy catalog without permission metadata only supports the default.
    guard providerControlsLoaded, !providerControlsLoading, permissionMode != "default" else { return [] }
    return [.init(id: "default", label: ConnectionCopy.defaultApproval)]
  }

  var requiresPermissionChoice: Bool {
    guard let provider = chosenProvider, !providerControlsLoading, providerControlsLoaded,
          let options = provider.permissions, !options.isEmpty else { return false }
    return !options.contains { $0.id == permissionMode } && Self.defaultPermission(for: provider) == nil
  }

  // A permission the Provider does not offer (or a restored permission the host
  // no longer reports). Never auto-replaced; the composer offers an explicit switch.
  var permissionSelectionIssue: String? {
    if providerControlsLoading { return nil }
    if let error = restoredControlErrors[.permission] { return error }
    guard let provider = chosenProvider else { return nil }
    if let permissions = provider.permissions {
      return permissions.contains(where: { $0.id == permissionMode }) ? nil : ConnectionCopy.permissionUnavailable
    }
    return permissionMode == "default" ? nil : ConnectionCopy.permissionUnavailable
  }
  var chosenModel: G0Transport.RunModelOption? {
    guard let chosenModelId else { return nil }
    return modelOptions.first(where: { $0.selectionId == chosenModelId })
  }
  var modelSelectionIssue: String? {
    // Nothing is known until the Provider's options arrive.
    if providerControlsLoading { return nil }
    if let error = restoredControlErrors[.model] ?? restoredControlErrors[.effort] { return error }
    if let chosenModelId, !modelOptions.contains(where: { $0.selectionId == chosenModelId }) {
      return ConnectionCopy.selectedModelUnavailable
    }
    if let chosenEffort, !effortOptions.contains(where: { $0.id == chosenEffort }) {
      return ConnectionCopy.selectedEffortUnavailable
    }
    return nil
  }
  private var currentProviderControls: G0Transport.RunProviderRef? {
    guard providerControlsLoaded, !providerControlsLoading, providerControlsError == nil,
          let provider = chosenProvider, provider.available,
          let cwd = chosen?.path, providerControlsCwd == cwd else { return nil }
    return provider
  }

  // A failed refresh needs a retry. Stale choices cannot authorize a reset,
  // and a full-access-only list without a default requires an explicit choice.
  var restoredControlsBlockSend: Bool {
    guard !restoredControlErrors.isEmpty else { return false }
    guard let provider = currentProviderControls else { return false }
    return restoredControlErrors[.permission] == nil || Self.defaultPermission(for: provider) != nil
  }

  var controlsReady: Bool {
    guard restoredControlsError == nil, let provider = currentProviderControls else { return false }
    if let permissions = provider.permissions {
      guard permissions.contains(where: { $0.id == permissionMode }) else { return false }
    } else if permissionMode != "default" {
      return false
    }
    if let chosenModelId, !(provider.models ?? []).contains(where: { $0.selectionId == chosenModelId }) { return false }
    if let chosenEffort, !effortOptions.contains(where: { $0.id == chosenEffort }) { return false }
    return true
  }

  var restoredControlErrors: [RestoredControl: String] {
    get {
      #if DEBUG
      if forcedStalePermission { return [.permission: ConnectionCopy.permissionUnavailable] }
      #endif
      return storedRestoredControlErrors
    }
    set { storedRestoredControlErrors = newValue }
  }
  var restoredControlsError: String? { restoredControlErrors.values.first }

  // Controls and slash commands belong to the same project, Provider and
  // Profile. Advance both generations before old callbacks can publish.
  func invalidateProviderReads() {
    commandsRequestGeneration += 1
    providerControlsRequestID += 1
    providerControlsTask?.cancel(); providerControlsTask = nil
    providerControlsLoaded = false; providerControlsCwd = nil
    providerControlsLoading = false; providerControlsError = nil
    commandsTask?.cancel(); commandsTask = nil; commands = .idle
  }

  func resetNewTaskContext() {
    // Only composer choices change. Existing runs/outbox already carry frozen
    // routing and must keep observing their original target and Provider.
    modelSelectionSession = nil
    chosen = nil; chosenProvider = nil; chosenModelId = nil; chosenEffort = nil
    permissionMode = "default"; latestProviderPreference = (nil, nil)
    restoredControlErrors = [:]; contextNeedsRestore = false
    invalidateProviderReads()
  }

  private func replaceRestoredContext(with provider: G0Transport.RunProviderRef?) {
    guard !hasRecoverableRun else { return }
    contextNeedsRestore = false
    activeRouting = nil
    latestProviderPreference = (provider?.id, provider?.agentProfileId)
  }

  func chooseProject(_ ref: G0Transport.RunProjectRef) {
    replaceRestoredContext(with: chosenProvider)
    if chosen?.path != ref.path { resetProjectPermission() }
    chosen = ref
    if let provider = chosenProvider {
      loadProviderControls(providerId: provider.id, cwd: ref.path, agentProfileId: provider.agentProfileId)
      loadCommands(providerId: provider.id, cwd: ref.path, agentProfileId: provider.agentProfileId)
    }
  }
  private func resetProjectPermission() {
    permissionMode = "default"
    providerControlsNeedDefaults = true
    restoredControlErrors[.permission] = nil
  }

  func chooseProvider(_ ref: G0Transport.RunProviderRef) {
    replaceRestoredContext(with: ref)
    applyProviderSelection(ref)
  }

  func applyProviderSelection(_ ref: G0Transport.RunProviderRef) {
    restoredControlErrors = [:]
    invalidateProviderReads()
    providerControlsNeedDefaults = true
    chosenProvider = ref
    chosenModelId = nil
    chosenEffort = nil
    permissionMode = Self.defaultPermission(for: ref) ?? "default"
    restoreModelSelection()
    if let cwd = chosen?.path {
      loadProviderControls(providerId: ref.id, cwd: cwd, agentProfileId: ref.agentProfileId)
      loadCommands(providerId: ref.id, cwd: cwd, agentProfileId: ref.agentProfileId)
    }
  }

  func controlsMatch(providerId: String, agentProfileId: String?, cwd: String) -> Bool {
    controlsReady && chosenProvider?.id == providerId && chosenProvider?.agentProfileId == agentProfileId && providerControlsCwd == cwd
  }

  func selectionMatches(_ session: SessionIdentity) -> Bool {
    if session.projectChat != nil && session != modelSelectionSession { return false }
    return session.scope == targetScope && chosen?.path == session.cwd &&
      chosenProvider?.id == session.providerId && chosenProvider?.agentProfileId == session.agentProfileId
  }

  func composerBlockReason(for page: SessionIdentity?) -> String? {
    guard page == activeSessionIdentity, page.map(selectionMatches) != false else {
      return providers == .loading || providerControlsLoading ? ConnectionCopy.providerControlsLoading : ConnectionCopy.sessionContextMismatch
    }
    return controlsReady ? nil : providerControlsNotice ?? ConnectionCopy.providerControlsUnavailable
  }

  func retryProviderControls() {
    guard let provider = chosenProvider, let cwd = chosen?.path else { return }
    if providerDiscoverySupported == false {
      loadProviders(preferredId: provider.id, preferredAgentProfileId: provider.agentProfileId, force: true)
    } else {
      loadProviderControls(providerId: provider.id, cwd: cwd, agentProfileId: provider.agentProfileId)
    }
  }

  // A restored choice (permission/model/effort) can be invalid for the Provider
  // the host just resolved. Re-reading the same snapshot cannot fix that, so this
  // explicit action drops ONLY the invalid restored choices back to the Provider's
  // reported defaults. A valid user choice is never touched.
  @discardableResult
  func useProviderDefaultsForRestoredControls() -> Bool {
    guard restoredControlsBlockSend else { return false }
    #if DEBUG
    forcedStalePermission = false
    #endif
    if restoredControlErrors[.permission] != nil, let provider = chosenProvider,
       let preferred = Self.defaultPermission(for: provider) {
      choosePermission(preferred)
    }
    if restoredControlErrors[.model] != nil || restoredControlErrors[.effort] != nil {
      chooseModel(nil)
    }
    return controlsReady
  }

  func loadSessionProviderControls(providerId: String, agentProfileId: String?, cwd: String, force: Bool = false) {
    // Session identity is presentation context, never a workspace grant. The
    // selected lookup and subsequent submit both revalidate it on the host.
    if chosen?.path != cwd {
      invalidateProviderReads()
      resetProjectPermission()
    }
    chosen = .init(path: cwd, label: URL(fileURLWithPath: cwd).lastPathComponent)
    loadProviders(preferredId: providerId, preferredAgentProfileId: agentProfileId, force: force)
    if let provider = chosenProvider, provider.id == providerId, provider.agentProfileId == agentProfileId,
       !force, !providerControlsLoading, !controlsMatch(providerId: providerId, agentProfileId: agentProfileId, cwd: cwd) {
      loadProviderControls(providerId: providerId, cwd: cwd, agentProfileId: agentProfileId)
    }
  }

  func applyProviderControls(_ controls: G0Transport.RunProviderRef, cwd: String) {
    providerControlsLoading = false
    providerControlsError = controls.available ? nil : ConnectionCopy.providerControlsUnavailable
    providerControlsLoaded = controls.available
    providerControlsCwd = controls.available ? cwd : nil
    chosenProvider = controls
    guard controls.available else { return }
    if contextNeedsRestore { _ = restoreActiveContext(); return }
    if providerControlsNeedDefaults {
      permissionMode = Self.defaultPermission(for: controls) ?? "default"
      providerControlsNeedDefaults = false
    }
    restoredControlErrors[.model] = chosenModelId.map { id in
      modelOptions.contains(where: { $0.selectionId == id }) ? nil : ConnectionCopy.modelUnavailable
    } ?? nil
    restoredControlErrors[.effort] = chosenEffort.map { id in
      effortOptions.contains(where: { $0.id == id }) ? nil : ConnectionCopy.effortUnavailable
    } ?? nil
    restoredControlErrors[.permission] = controls.permissions.map { permissions in
      permissions.contains(where: { $0.id == permissionMode }) ? nil : ConnectionCopy.permissionUnavailable
    } ?? (permissionMode == "default" ? nil : ConnectionCopy.permissionUnavailable)
  }

  func loadProviderControls(providerId: String, cwd: String, agentProfileId: String?) {
    providerControlsRequestID += 1
    let requestID = providerControlsRequestID
    providerControlsTask?.cancel(); providerControlsTask = nil
    providerControlsLoaded = false
    providerControlsCwd = nil
    providerControlsError = nil
    providerControlsLoading = true
    #if DEBUG
    if mockMode, let provider = chosenProvider {
      if failNextPreviewControlsRead {
        failNextPreviewControlsRead = false
        providerControlsLoading = false
        providerControlsError = ConnectionCopy.providerControlsUnavailable
      } else {
        applyProviderControls(provider, cwd: cwd)
      }
      return
    }
    #endif
    if providerDiscoverySupported == false, let provider = chosenProvider {
      // Preserve the negotiated legacy snapshot contract; it is not advertised
      // as a fresh cwd-scoped catalog. Submission remains host-authorized.
      applyProviderControls(provider, cwd: cwd)
      return
    }
    guard let client = makeClient() else {
      providerControlsLoading = false
      providerControlsError = ConnectionCopy.providerControlsUnavailable
      return
    }
    providerControlsTask = Task { [weak self] in
      do {
        let controls: G0Transport.RunProviderRef
        #if DEBUG
        if let read = self?.providerControlsFixture { controls = try await read(providerId, cwd, agentProfileId) }
        else { controls = try await client.providerControls(providerId: providerId, cwd: cwd, agentProfileId: agentProfileId) }
        #else
        controls = try await client.providerControls(providerId: providerId, cwd: cwd, agentProfileId: agentProfileId)
        #endif
        await MainActor.run {
          guard let self, self.providerControlsRequestID == requestID,
                self.chosen?.path == cwd, self.chosenProvider.map({ Self.sameProviderContext($0, controls) }) == true else { return }
          self.providerControlsTask = nil
          self.applyProviderControls(controls, cwd: cwd)
        }
      } catch {
        await MainActor.run {
          guard let self, self.providerControlsRequestID == requestID else { return }
          self.providerControlsTask = nil
          self.providerControlsLoading = false
          self.providerControlsError = ConnectionCopy.providerControlsUnavailable
        }
      }
    }
  }
  func chooseModel(_ id: String?) {
    guard id == nil || modelOptions.contains(where: { $0.selectionId == id }) else { return }
    restoredControlErrors[.model] = nil
    restoredControlErrors[.effort] = nil
    contextNeedsRestore = false
    chosenModelId = id
    chosenEffort = nil
    rememberModelSelection()
  }
  func chooseEffort(_ id: String?) {
    guard id == nil || effortOptions.contains(where: { $0.id == id }) else { return }
    restoredControlErrors[.effort] = nil
    contextNeedsRestore = false
    chosenEffort = id
    rememberModelSelection()
  }

  func modelSelectionKey() -> String? {
    guard let provider = chosenProvider else { return nil }
    if let session = modelSelectionSession,
       session.providerId != provider.id || session.agentProfileId != provider.agentProfileId { return nil }
    let gateway = loadConnection().map { RemoteHistoryCache.catalogKey(connection: $0, target: targetScope) } ?? "preview"
    let fields: [String]
    if let session = modelSelectionSession, let target = session.projectChat {
      fields = [gateway, provider.id, provider.agentProfileId ?? "", "project", session.cwd, target.rootId, target.conversationId]
    } else {
      fields = [gateway, provider.id, provider.agentProfileId ?? "", modelSelectionSession == nil ? "new" : "session",
                modelSelectionSession?.cwd ?? "", modelSelectionSession?.externalSessionId ?? "", modelSelectionSession?.localId ?? ""]
    }
    return SHA256.hash(data: try! JSONEncoder().encode(fields)).map { String(format: "%02x", $0) }.joined()
  }

  func storedModelSelections() -> [ModelSelection] {
    // Preview/offline fixtures must never read or alter a real pairing's preferences.
    guard loadConnection() != nil, !historyOnly,
          let data = connections.defaults.data(forKey: Self.modelSelectionsKey) else { return modelSelections }
    return (try? JSONDecoder().decode([ModelSelection].self, from: data)) ?? []
  }

  func rememberModelSelection() {
    guard let key = modelSelectionKey(), !historyOnly else { return }
    var entries = storedModelSelections().filter { $0.key != key }
    entries.append(ModelSelection(key: key, modelId: chosenModelId, effort: chosenEffort))
    // Preferences, not an audit log: retain the most recent 128 contexts.
    modelSelections = Array(entries.suffix(128))
    if loadConnection() != nil {
      connections.defaults.set(try! JSONEncoder().encode(modelSelections), forKey: Self.modelSelectionsKey)
    }
  }

  func restoreModelSelection() {
    let selection = modelSelectionKey().flatMap { key in storedModelSelections().first { $0.key == key } }
    chosenModelId = selection?.modelId
    chosenEffort = selection?.effort
    restoredControlErrors[.model] = nil
    restoredControlErrors[.effort] = nil
  }

  func activateModelSelection(for identity: SessionIdentity) {
    guard modelSelectionSession != identity else { return }
    modelSelectionSession = identity
    restoreModelSelection()
  }

  func choosePermission(_ id: String) {
    guard permissionOptions.contains(where: { $0.id == id }) else { return }
    restoredControlErrors[.permission] = nil
    contextNeedsRestore = false
    providerControlsNeedDefaults = false
    permissionMode = id
  }

  actor CatalogProgress {
    var receivedPage = false
    func markPage() { receivedPage = true }
  }
}
