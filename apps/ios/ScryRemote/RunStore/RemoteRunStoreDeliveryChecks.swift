import Foundation
import RemoteTransport

#if DEBUG
extension RemoteRunStore {
  static func checkDeliveryPersistence(directory: URL, connection: RemoteConnection, connections: RemoteConnectionStore,
                                       disk: RemoteHistoryCache, scope a: ExecutionTargetScope,
                                       routing: RemoteRunClient.Routing, identity: SessionIdentity,
                                       checks: inout [(String, Bool)]) async throws {
    await checkProjectConversationHistory(directory: directory.appendingPathComponent("project-history"),
      connections: connections, disk: disk, scope: a, checks: &checks)
    try checkProjectConversationDelivery(directory: directory.appendingPathComponent("project-delivery"),
      connection: connection, connections: connections, disk: disk, scope: a, checks: &checks)
    // D2: only a run the host bound makes the next send a queue claim, and the claim must survive
    // the send becoming focused (the store clears the live run there) and a relaunch (the outbox is
    // reloaded). Both are decided by the persisted routing, not by store state read afterwards.
    let claim = RemoteRunStore.queueClaimFor
    checks.append(("delivery.queueClaimNeedsBoundLiveRun",
      claim(false, true, "run-live") == nil && claim(true, false, "run-live") == nil
        && claim(true, true, nil) == nil && claim(true, true, "run-live") == "run-live"))
    let claimPending = PendingSubmission(intentId: "queued-claim",
      routing: RemoteRunClient.Routing(cwd: "/repo", providerId: "pi", agentProfileId: nil,
                                       prompt: "queued", queueBehindRunId: "run-live"),
      identity: identity)
    let restoredClaim = try JSONDecoder().decode(PendingSubmission.self,
      from: JSONEncoder().encode(claimPending))
    checks.append(("delivery.queueClaimSurvivesOutboxRestore",
      restoredClaim.routing.queueBehindRunId == "run-live"))

    let gatewayDirectory = directory.appendingPathComponent("gateway-receipt")
    let forwarded = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: gatewayDirectory, targetScope: a)
    let missing = PendingSubmission(intentId: "forwarded-intent", routing: routing, identity: identity,
                                    uncertainty: "target_delivery_unknown", attempted: true)
    let background = PendingSubmission(intentId: "background-intent", routing: routing, identity: identity,
                                       uncertainty: "target_delivery_unknown", attempted: true)
    forwarded.outbox = [missing, background]
    forwarded.pendingSubmission = missing
    guard forwarded.persistOutbox(forwarded.outbox),
          forwarded.saveRecoveryCheckpoint(intentId: missing.intentId, routing: routing, identity: identity, runId: nil)
    else { throw CocoaError(.fileWriteUnknown) }
    forwarded.intentStatusFixture = { _ in nil }
    forwarded.reconcileUncertain()
    await forwarded.deliveryTasks[missing.intentId]?.value
    checks.append(("delivery.gatewayRegistrationAbsentAllowsDiscard",
      forwarded.canDiscardUncertainSend(intentId: missing.intentId) &&
      forwarded.uncertainSendHint(intentId: missing.intentId) == ConnectionCopy.unrecordedIntent))
    forwarded.intentStatusFixture = { _ in throw G0Transport.RunError.host(code: "unknown_receipts_pending") }
    let focusedNotice = forwarded.submitError
    forwarded.reconcileUncertain(intentId: background.intentId)
    await forwarded.deliveryTasks[background.intentId]?.value
    checks.append(("delivery.gatewayCheckScopedToOriginalIntent",
      forwarded.submitError == focusedNotice && forwarded.canDiscardUncertainSend(intentId: missing.intentId) &&
      forwarded.uncertainSendHint(intentId: background.intentId) == ConnectionCopy.gatewayReceiptPending))
    forwarded.reconcileUncertain()
    let protectedDuringCheck = !forwarded.canDiscardUncertainSend(intentId: missing.intentId)
    await forwarded.deliveryTasks[missing.intentId]?.value
    let refused = forwarded.discardUncertainSend(intentId: missing.intentId)
    let resumed = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: gatewayDirectory, targetScope: a)
    checks.append(("delivery.gatewayPendingPreservesRetryAfterRestart",
      protectedDuringCheck && refused == nil && forwarded.submitError == ConnectionCopy.gatewayReceiptPending &&
      resumed.pendingSubmission?.intentId == missing.intentId && resumed.outbox.first?.identity == identity &&
      resumed.outbox.first?.routing == routing && resumed.deliveryTasks.isEmpty &&
      resumed.uncertainSendHint(intentId: missing.intentId) == ConnectionCopy.gatewayReceiptPending &&
      !resumed.canDiscardUncertainSend(intentId: missing.intentId)))
    resumed.retryUncertainSend(intentId: missing.intentId)
    checks.append(("delivery.gatewayRetryReusesOriginalIntent",
      resumed.deliveryTasks[missing.intentId] != nil && resumed.outbox.first?.intentId == missing.intentId &&
      resumed.outbox.first?.identity == identity && resumed.outbox.first?.routing == routing &&
      resumed.outbox.first?.uncertainty == nil && resumed.deliveryTasks[background.intentId] == nil))
    resumed.deliveryTasks[missing.intentId]?.cancel()
    resumed.deliveryTasks[missing.intentId] = nil
    let firstAttemptDirectory = directory.appendingPathComponent("delivery-first-attempt-failure")
    try Data("not-a-directory".utf8).write(to: firstAttemptDirectory)
    let firstAttempt = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: firstAttemptDirectory, targetScope: a)
    firstAttempt.chosen = .init(path: "/repo", label: "repo")
    firstAttempt.chosenProvider = .init(id: "pi", label: "Pi", available: true)
    let initialSubmit = firstAttempt.submit(prompt: "must not submit", providerId: "pi")
    checks.append(("delivery.firstOutboxPersistenceFailurePreventsSubmission",
      !initialSubmit && firstAttempt.outbox.isEmpty && firstAttempt.deliveryTasks.isEmpty))
    let firstPending = PendingSubmission(intentId: "first-attempt-persistence-failure", routing: routing, identity: identity)
    firstAttempt.outbox = [firstPending]
    firstAttempt.startDelivery(firstPending)
    checks.append(("delivery.attemptMarkerPersistenceFailurePreventsSubmission",
      firstAttempt.deliveryTasks.isEmpty && firstAttempt.outbox.first?.attempted == false && firstAttempt.outbox.first?.uncertainty == nil))
    if let retry = firstAttempt.outbox.first { firstAttempt.startDelivery(retry) }
    checks.append(("delivery.failedAttemptPersistenceCannotBeBypassedOnRetry",
      firstAttempt.deliveryTasks.isEmpty && firstAttempt.outbox.first?.attempted == false && firstAttempt.attemptedDeliveryIntentIds.isEmpty))

    let wakeStore = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: directory.appendingPathComponent("delivery-wake"), targetScope: a)
    let wakePending = PendingSubmission(intentId: "foreground-wake", routing: routing, identity: identity, attempted: true)
    wakeStore.outbox = [wakePending]
    wakeStore.pausedDeliveries.insert(wakePending.intentId)
    wakeStore.deliveryTasks[wakePending.intentId] = Task { try? await Task.sleep(for: .seconds(60)) }
    wakeStore.wakeDelivery()
    checks.append(("delivery.foregroundWakeRestartsAttemptedBackoff",
      wakeStore.deliveryTasks[wakePending.intentId] != nil && wakeStore.pausedDeliveries.isEmpty))
    for task in wakeStore.deliveryTasks.values { task.cancel() }
    wakeStore.deliveryTasks = [:]

    let multiStore = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: directory.appendingPathComponent("delivery-multiple"), targetScope: a)
    let focusedPending = PendingSubmission(intentId: "focused-message", routing: routing, identity: identity)
    let backgroundPending = PendingSubmission(intentId: "background-message", routing: routing, identity: identity)
    multiStore.outbox = [focusedPending, backgroundPending]
    multiStore.pendingSubmission = focusedPending
    guard multiStore.persistOutbox(multiStore.outbox),
          multiStore.saveRecoveryCheckpoint(intentId: focusedPending.intentId, routing: routing,
            identity: identity, runId: nil) else { throw CocoaError(.fileWriteUnknown) }
    guard multiStore.markDeliveryAttempted(backgroundPending) else { throw CocoaError(.fileWriteUnknown) }
    let staleSnapshot = [focusedPending, backgroundPending]
    guard multiStore.persistOutbox(staleSnapshot), let multiURL = multiStore.outboxURL,
          let multiData = try? Data(contentsOf: multiURL),
          let multiFile = try? JSONDecoder().decode(OutboxFile.self, from: multiData),
          let multiRecoveryURL = multiStore.recoveryURL,
          let multiRecoveryData = try? Data(contentsOf: multiRecoveryURL),
          let multiRecovery = try? JSONDecoder().decode(RecoveryCheckpoint.self, from: multiRecoveryData) else {
      throw CocoaError(.fileReadUnknown)
    }
    checks.append(("delivery.multipleItemsRetainAttemptMarkerAcrossLaterPersistence",
      multiFile.items.count == 2 && multiFile.items.first?.attempted == false && multiFile.items.last?.attempted == true &&
      multiRecovery.intentId == focusedPending.intentId))

    let finalFailureDirectory = directory.appendingPathComponent("delivery-final-persistence-failure")
    try FileManager.default.createDirectory(at: finalFailureDirectory, withIntermediateDirectories: true)
    let finalFailure = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: finalFailureDirectory, targetScope: a)
    let finalPending = PendingSubmission(intentId: "final-persistence-failure", routing: routing, identity: identity)
    finalFailure.outbox = [finalPending]; finalFailure.pendingSubmission = finalPending
    finalFailure.activeSessionIdentity = identity; finalFailure.activeRouting = routing; finalFailure.lifecycle = .submitting
    guard finalFailure.persistOutbox([finalPending]),
          finalFailure.saveRecoveryCheckpoint(intentId: finalPending.intentId, routing: routing,
            identity: identity, runId: nil) else { throw CocoaError(.fileWriteUnknown) }
    guard finalFailure.markDeliveryAttempted(finalPending) else { throw CocoaError(.fileWriteUnknown) }
    let blockedOutbox = finalFailure.outboxURL!
    let stateParent = blockedOutbox.deletingLastPathComponent()
    let heldParent = stateParent.appendingPathExtension("held")
    // Make the directory temporarily unavailable without changing the older
    // durable outbox. Restore that same directory before relaunching the store.
    try FileManager.default.moveItem(at: stateParent, to: heldParent)
    try Data("unavailable-directory".utf8).write(to: stateParent)
    finalFailure.deliveryFinished(finalPending, result: .uncertain("target_delivery_unknown"),
      client: RemoteRunClient(connection: connection, executionTarget: a.targetBinding))
    try FileManager.default.removeItem(at: stateParent)
    try FileManager.default.moveItem(at: heldParent, to: stateParent)
    let restoredAfterFinalFailure = RemoteRunStore(connections: connections, historyDisk: disk,
      stateDirectory: finalFailureDirectory, targetScope: a)
    checks.append(("delivery.failedFinalPersistenceRestoresPausedIntent",
      restoredAfterFinalFailure.outbox.first?.attempted == true &&
      restoredAfterFinalFailure.outbox.first?.uncertainty == "delivery_attempted" &&
      restoredAfterFinalFailure.deliveryTasks.isEmpty &&
      FileManager.default.fileExists(atPath: blockedOutbox.path)))

    let legacyDirectory = directory.appendingPathComponent("delivery-legacy")
    let legacyStore = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: legacyDirectory, targetScope: a)
    let legacyPending = PendingSubmission(intentId: "legacy-intent", routing: routing, identity: identity, attempted: nil)
    guard legacyStore.persistOutbox([legacyPending]) else { throw CocoaError(.fileWriteUnknown) }
    let restoredLegacy = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: legacyDirectory, targetScope: a)
    checks.append(("delivery.legacyUnknownAttemptIsPaused", restoredLegacy.outbox.first?.uncertainty == "legacy_delivery_state_unknown" && restoredLegacy.deliveryTasks.isEmpty))

    let queuedDirectory = directory.appendingPathComponent("delivery-never-attempted")
    let queuedStore = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: queuedDirectory, targetScope: a)
    let queuedPending = PendingSubmission(intentId: "never-attempted", routing: routing, identity: identity)
    guard queuedStore.persistOutbox([queuedPending]) else { throw CocoaError(.fileWriteUnknown) }
    let restoredQueued = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: queuedDirectory, targetScope: a)
    checks.append(("delivery.neverAttemptedQueueStillStarts", restoredQueued.deliveryTasks[queuedPending.intentId] != nil))
    for task in restoredQueued.deliveryTasks.values { task.cancel() }
    restoredQueued.deliveryTasks = [:]
    guard multiStore.persistOutbox([]) else { throw CocoaError(.fileWriteUnknown) }
    checks.append(("delivery.attemptMarkersReleasedWithOutbox", multiStore.attemptedDeliveryIntentIds.isEmpty))

  }
}
#endif
