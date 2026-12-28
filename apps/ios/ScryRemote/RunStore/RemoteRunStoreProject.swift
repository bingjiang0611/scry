import Foundation
import RemoteTransport

extension RemoteRunStore {
  var projectConnectionRevision: Int? {
    connectionObservation == .reachable ? connectionSuccessRevision : nil
  }

  func ownsProjectConversation(_ identity: SessionIdentity) -> Bool {
    guard let target = identity.projectChat, identity.isProjectConversation else { return false }
    return identity == .project(providerId: identity.providerId, agentProfileId: identity.agentProfileId,
                                cwd: identity.cwd, projectChat: target, scope: targetScope)
  }

  // Selecting a root or one of its children is a read. Leave any other
  // unresolved intent focused until the user explicitly leaves that run.
  @discardableResult
  func prepareProjectConversation(_ identity: SessionIdentity) -> Bool {
    guard !historyOnly, ownsProjectConversation(identity) else { return false }
    let changed = activeSessionIdentity != identity
    if changed {
      guard !hasUnresolvedRun, resetRun() else { return false }
      activeSessionIdentity = identity
    }
    if changed || modelSelectionSession != identity {
      resetNewTaskContext()
      modelSelectionSession = identity
      contextNeedsRestore = activeRouting != nil
    }
    if contextNeedsRestore {
      loadActiveContext()
    } else if !selectionMatches(identity) || (!providerControlsLoaded && !providerControlsLoading) {
      loadSessionProviderControls(providerId: identity.providerId, agentProfileId: identity.agentProfileId, cwd: identity.cwd)
    }
    return true
  }

  @discardableResult
  func resumeObservation(runId: String, project identity: SessionIdentity) -> Bool {
    guard !historyOnly, ownsProjectConversation(identity), activeSessionIdentity == identity,
          !runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          pendingSubmission == nil, let client = makeClient() else { return false }
    if self.runId == runId {
      if pollTask == nil && !terminalDrainCompleted && !observationInterrupted { resumeObservation(runId: runId) }
      return true
    }
    guard !hasUnresolvedRun else { return false }
    archiveActiveTurnIfNeeded()
    clearRunState()
    activeSessionIdentity = identity
    self.runId = runId
    lifecycle = .recorded
    _ = saveRecoveryCheckpoint(intentId: nil, routing: nil, identity: identity, runId: runId)
    startPolling(runId: runId, client: client, generation: generation, identity: identity)
    return true
  }
}
