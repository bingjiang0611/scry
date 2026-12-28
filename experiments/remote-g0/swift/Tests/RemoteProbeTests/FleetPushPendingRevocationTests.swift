import Foundation
import XCTest
@testable import RemoteTransport

final class FleetPushPendingRevocationTests: XCTestCase {
  private let old = G0Transport.FleetPushRevocationIdentity(hostId: "host-old", deviceId: "device-old")
  private let otherHost = G0Transport.FleetPushRevocationIdentity(hostId: "host-new", deviceId: "device-old")
  private let otherDevice = G0Transport.FleetPushRevocationIdentity(hostId: "host-old", deviceId: "device-new")

  func testPendingRevocationPersistsOnlyNonSecretIdentityFieldsAndBoundedReason() throws {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: String(repeating: "h", count: 400), reason: .transportFailed)
    let encoded = try XCTUnwrap(pending.encodedData())
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    let entries = try XCTUnwrap(json["entries"] as? [[String: Any]])
    let entry = try XCTUnwrap(entries.first)
    XCTAssertEqual(Set(entry.keys), ["identity", "host", "phase", "reason"])
    let identity = try XCTUnwrap(entry["identity"] as? [String: Any])
    XCTAssertEqual(Set(identity.keys), ["hostId", "deviceId"])
    XCTAssertEqual(entry["phase"] as? String, "awaitingRetry")
    XCTAssertEqual(entry["reason"] as? String, "transport_failed")
    XCTAssertEqual((entry["host"] as? String)?.count, 253)
    XCTAssertEqual(G0Transport.FleetPushPendingRevocations.decoded(from: encoded), pending)
    XCTAssertEqual(G0Transport.FleetPushPendingRevocations.decoded(from: Data("corrupt".utf8)), .init())
    XCTAssertEqual(G0Transport.FleetPushPendingRevocations.decoded(from: nil), .init())
  }

  func testRevocationErrorsMapToBoundedReasonCodesNeverConfirmation() {
    let cases: [(G0Transport.RunError, G0Transport.FleetPushRevocationFailure)] = [
      (.host(code: "unknown_op"), .unsupportedHost),
      (.host(code: "unsupported_op"), .unsupportedHost),
      (.host(code: "fleet_push_disabled"), .pushDisabled),
      (.host(code: "device_not_authorized"), .authorizationRejected),
      (.host(code: "grant_expired"), .authorizationRejected),
      (.host(code: "grant_revoked"), .authorizationRejected),
      (.host(code: "protocol_upgrade_client"), .protocolMismatch),
      (.host(code: "protocol_upgrade_host"), .protocolMismatch),
      (.host(code: "secret-ish-error-\(String(repeating: "x", count: 200))"), .hostRejected)
    ]
    for (error, expected) in cases {
      XCTAssertEqual(G0Transport.FleetPushRevocationFailure.classify(error), expected)
    }
    struct OtherError: Error {}
    XCTAssertEqual(G0Transport.FleetPushRevocationFailure.classify(OtherError()), .transportFailed)
    let allowed = Set([
      "timeout", "transport_failed", "missing_credentials", "unsupported_host",
      "push_disabled", "authorization_rejected", "protocol_mismatch", "not_revoked",
      "host_rejected", "legacy_opt_in"
    ])
    for failure in [G0Transport.FleetPushRevocationFailure.timeout, .transportFailed, .missingCredentials,
                    .unsupportedHost, .pushDisabled, .authorizationRejected, .protocolMismatch,
                    .notRevoked, .hostRejected, .legacyOptIn] {
      XCTAssertTrue(allowed.contains(failure.rawValue))
      XCTAssertLessThanOrEqual(failure.rawValue.count, 24)
    }
    XCTAssertFalse(allowed.contains("confirmed"))
    XCTAssertFalse(allowed.contains("unknown_op"))
  }

  func testOnlyRevokeReceiptUnregisteredConfirmsPending() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    pending.recordUnconfirmed(identity: otherHost, host: "other.example", reason: .timeout)

    XCTAssertFalse(pending.resolveConfirmedRevocation(
      identity: old, receipt: .init(enabled: true, registered: true)))
    XCTAssertFalse(pending.resolveConfirmedRevocation(
      identity: old, receipt: .init(enabled: false, registered: true, reason: "not_configured")))
    XCTAssertEqual(pending.entries.count, 2)

    XCTAssertTrue(pending.resolveConfirmedRevocation(
      identity: old, receipt: .init(enabled: true, registered: false)))
    XCTAssertEqual(pending.entries.map(\.identity), [otherHost])
  }

  func testSuccessfulReregistrationReplacesPendingOnlyWhenRegistered() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    pending.recordUnconfirmed(identity: otherHost, host: "other.example", reason: .timeout)

    XCTAssertFalse(pending.resolveReplacedByRegistration(
      identity: old, receipt: .init(enabled: true, registered: false)))
    XCTAssertFalse(pending.resolveReplacedByRegistration(
      identity: old, receipt: .init(enabled: false, registered: true)))
    XCTAssertEqual(pending.entries.count, 2)

    XCTAssertTrue(pending.resolveReplacedByRegistration(
      identity: old, receipt: .init(enabled: true, registered: true)))
    XCTAssertEqual(pending.entries.map(\.identity), [otherHost])
  }

  func testOptInRecordDoesNotTransferToNewHostOrDevice() throws {
    let record = G0Transport.FleetPushOptInRecord(identity: old)
    XCTAssertTrue(record.isActive(for: old))
    XCTAssertFalse(record.isActive(for: otherHost))
    XCTAssertFalse(record.isActive(for: otherDevice))
    XCTAssertFalse(record.isActive(for: nil))
    let encoded = try XCTUnwrap(record.encodedData())
    XCTAssertEqual(G0Transport.FleetPushOptInRecord.decoded(from: encoded), record)
    XCTAssertNil(G0Transport.FleetPushOptInRecord.decoded(from: nil))
    XCTAssertNil(G0Transport.FleetPushOptInRecord.decoded(from: Data("corrupt".utf8)))
  }

  func testLateErrorDoesNotResurrectResolvedOrOverwriteManualPending() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    XCTAssertTrue(pending.resolveReplacedByRegistration(
      identity: old, receipt: .init(enabled: true, registered: true)))
    XCTAssertFalse(pending.noteUnconfirmedIfPending(identity: old, reason: .timeout))
    XCTAssertTrue(pending.isEmpty)

    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    pending.reconcile(current: otherHost, credentials: .present)
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)
    XCTAssertTrue(pending.noteUnconfirmedIfPending(identity: old, reason: .missingCredentials))
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)
    XCTAssertEqual(pending.entries.first?.reason, "missing_credentials")
    XCTAssertFalse(pending.noteUnconfirmedIfPending(identity: otherDevice, reason: .timeout))
  }

  func testLegacyOptInMigratesToPendingRevocationWithoutOverwritingExistingEntry() throws {
    var pending = G0Transport.FleetPushPendingRevocations()
    XCTAssertTrue(pending.migrateLegacyOptIn(identity: old, host: "old.example"))
    XCTAssertEqual(pending.entries.count, 1)
    XCTAssertEqual(pending.entries.first?.identity, old)
    XCTAssertEqual(pending.entries.first?.phase, .awaitingRetry)
    XCTAssertEqual(pending.entries.first?.reason, "legacy_opt_in")
    XCTAssertFalse(pending.migrateLegacyOptIn(identity: old, host: "other.example"))
    XCTAssertEqual(pending.entries.count, 1)
    XCTAssertEqual(pending.entries.first?.host, "old.example")

    var manual = G0Transport.FleetPushPendingRevocations()
    manual.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    manual.reconcile(current: nil, credentials: .absent)
    XCTAssertEqual(manual.entries.first?.phase, .manualMacRevoke)
    XCTAssertFalse(manual.migrateLegacyOptIn(identity: old, host: "old.example"))
    XCTAssertEqual(manual.entries.first?.phase, .manualMacRevoke)
    XCTAssertEqual(manual.entries.first?.reason, "transport_failed")
  }

  func testManualAcknowledgementClearsOnlyMatchingManualIdentity() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .legacyOptIn)
    pending.reconcile(current: nil, credentials: .absent)
    pending.recordUnconfirmed(identity: otherHost, host: "other.example", reason: .timeout)

    XCTAssertEqual(pending.entries.first { $0.identity == old }?.phase, .manualMacRevoke)
    XCTAssertFalse(pending.acknowledgeManualMacRevoke(identity: otherHost))
    XCTAssertEqual(pending.entries.count, 2)
    XCTAssertTrue(pending.acknowledgeManualMacRevoke(identity: old))
    XCTAssertEqual(pending.entries.map(\.identity), [otherHost])
    XCTAssertFalse(pending.acknowledgeManualMacRevoke(identity: old))
  }

  func testRetryRequiresExactOldIdentityAndPresentCredentials() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    XCTAssertEqual(pending.retryable(for: old, credentials: .present)?.identity, old)
    XCTAssertNil(pending.retryable(for: old, credentials: .absent))
    XCTAssertNil(pending.retryable(for: old, credentials: .unavailable))
    XCTAssertNil(pending.retryable(for: otherHost, credentials: .present))
    XCTAssertNil(pending.retryable(for: otherDevice, credentials: .present))

    pending.reconcile(current: old, credentials: .unavailable)
    XCTAssertEqual(pending.entries.first?.phase, .awaitingRetry)
    XCTAssertEqual(pending.retryable(for: old, credentials: .present)?.identity, old)

    pending.reconcile(current: old, credentials: .absent)
    XCTAssertNil(pending.retryable(for: old, credentials: .present))
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)
  }

  func testReconcileAndResolveIsolateOldHostsAndNewIdentities() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    pending.recordUnconfirmed(identity: otherHost, host: "other.example", reason: .timeout)
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .notRevoked)
    XCTAssertEqual(pending.entries.count, 2)
    XCTAssertEqual(pending.entries.first?.reason, "not_revoked")

    pending.reconcile(current: otherHost, credentials: .present)
    XCTAssertNil(pending.retryable(for: old, credentials: .present))
    XCTAssertEqual(pending.retryable(for: otherHost, credentials: .present)?.identity, otherHost)
    XCTAssertEqual(pending.entries.first { $0.identity == old }?.phase, .manualMacRevoke)
    XCTAssertEqual(pending.entries.first { $0.identity == otherHost }?.phase, .awaitingRetry)

    pending.resolve(identity: otherHost)
    XCTAssertEqual(pending.entries.map(\.identity), [old])
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)

    pending.reconcile(current: nil, credentials: .absent)
    XCTAssertTrue(pending.entries.allSatisfy { $0.phase == .manualMacRevoke })
  }

  func testReplacedOptInKeepsManualReminderForOldIdentityOnly() {
    var pending = G0Transport.FleetPushPendingRevocations()
    XCTAssertTrue(pending.recordManualMacRevoke(identity: old, host: "old.example",
                                                reason: .missingCredentials))
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)
    XCTAssertEqual(pending.entries.first?.reason, "missing_credentials")
    XCTAssertFalse(pending.recordManualMacRevoke(identity: old, host: "other.example",
                                                 reason: .timeout))
    XCTAssertEqual(pending.entries.count, 1)
    XCTAssertEqual(pending.entries.first?.host, "old.example")
    pending.reconcile(current: otherHost, credentials: .present)
    XCTAssertNil(pending.retryable(for: otherHost, credentials: .present))
    XCTAssertNil(pending.retryable(for: old, credentials: .present))
    XCTAssertEqual(pending.entries.first?.identity, old)
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)

    // An existing retryable entry for the old identity becomes the reminder
    // instead of being overwritten or retried by the new pairing.
    var existing = G0Transport.FleetPushPendingRevocations()
    existing.recordUnconfirmed(identity: old, host: "old.example", reason: .timeout)
    XCTAssertFalse(existing.recordManualMacRevoke(identity: old, host: "old.example",
                                                  reason: .missingCredentials))
    existing.reconcile(current: otherHost, credentials: .present)
    XCTAssertEqual(existing.entries.count, 1)
    XCTAssertEqual(existing.entries.first?.phase, .manualMacRevoke)
    XCTAssertEqual(existing.entries.first?.reason, "timeout")
    XCTAssertNil(existing.retryable(for: otherHost, credentials: .present))
  }

  func testStaleRevocationNeverRecordsRetryOrCurrentDeviceReminder() {
    var pending = G0Transport.FleetPushPendingRevocations()
    // The repaired pairing now owns the same identity: neither an automatic
    // retry nor a Mac-side reminder may target the current device.
    XCTAssertFalse(pending.recordStaleUnconfirmed(identity: old, host: "old.example",
                                                  reason: .timeout, current: old))
    XCTAssertTrue(pending.isEmpty)
    XCTAssertNil(pending.retryable(for: old, credentials: .present))

    XCTAssertTrue(pending.recordStaleUnconfirmed(identity: old, host: "old.example",
                                                  reason: .notRevoked, current: otherHost))
    XCTAssertEqual(pending.entries.count, 1)
    XCTAssertEqual(pending.entries.first?.identity, old)
    XCTAssertEqual(pending.entries.first?.phase, .manualMacRevoke)
    XCTAssertEqual(pending.entries.first?.reason, "not_revoked")
    XCTAssertNil(pending.retryable(for: old, credentials: .present))
    XCTAssertNil(pending.retryable(for: otherHost, credentials: .present))

    var unpaired = G0Transport.FleetPushPendingRevocations()
    XCTAssertTrue(unpaired.recordStaleUnconfirmed(identity: old, host: "old.example",
                                                  reason: .missingCredentials, current: nil))
    XCTAssertEqual(unpaired.entries.first?.phase, .manualMacRevoke)
    XCTAssertNil(unpaired.retryable(for: old, credentials: .present))
  }

  func testRepairedSameIdentityDiscardsOldAutomaticRetry() {
    var pending = G0Transport.FleetPushPendingRevocations()
    pending.recordUnconfirmed(identity: old, host: "old.example", reason: .timeout)
    pending.recordUnconfirmed(identity: otherHost, host: "other.example", reason: .transportFailed)
    pending.recordManualMacRevoke(identity: otherDevice, host: "other.example", reason: .notRevoked)

    XCTAssertTrue(pending.discardRetry(identity: old))
    XCTAssertFalse(pending.discardRetry(identity: old))
    XCTAssertNil(pending.retryable(for: old, credentials: .present))
    XCTAssertFalse(pending.entries.contains { $0.identity == old })
    XCTAssertEqual(pending.retryable(for: otherHost, credentials: .present)?.identity, otherHost)
    XCTAssertFalse(pending.discardRetry(identity: otherDevice))
    XCTAssertEqual(pending.entries.first { $0.identity == otherDevice }?.phase, .manualMacRevoke)
  }

  func testOptInRecordPersistsHostWithoutTransferringToNewIdentity() throws {
    let record = G0Transport.FleetPushOptInRecord(identity: old,
                                                  host: String(repeating: "h", count: 300))
    XCTAssertTrue(record.isActive(for: old))
    XCTAssertFalse(record.isActive(for: otherHost))
    XCTAssertFalse(record.isActive(for: otherDevice))
    XCTAssertEqual(record.host?.count, 253)
    let encoded = try XCTUnwrap(record.encodedData())
    XCTAssertEqual(G0Transport.FleetPushOptInRecord.decoded(from: encoded), record)

    let legacyData = try JSONEncoder().encode(
      ["identity": ["hostId": "host-old", "deviceId": "device-old"]])
    let legacy = try XCTUnwrap(G0Transport.FleetPushOptInRecord.decoded(from: legacyData))
    XCTAssertNil(legacy.host)
    XCTAssertTrue(legacy.isActive(for: old))
  }

  func testPairingChangeKeepsRetryIntentForRoutingOnlyAndDropsItForNewGrant() {
    var routing = G0Transport.FleetPushPendingRevocations()
    routing.recordUnconfirmed(identity: old, host: "old.example", reason: .transportFailed)
    routing.recordManualMacRevoke(identity: otherDevice, host: "other.example", reason: .notRevoked)

    // Same host/device identity with updated routing keeps the old grant and
    // its retry intent untouched.
    XCTAssertFalse(routing.applyPairingChange(.routingOnly, identity: old))
    routing.reconcile(current: old, credentials: .present)
    XCTAssertEqual(routing.retryable(for: old, credentials: .present)?.identity, old)
    XCTAssertEqual(routing.entries.first { $0.identity == old }?.phase, .awaitingRetry)
    XCTAssertNil(routing.retryable(for: otherDevice, credentials: .present))
    XCTAssertEqual(routing.entries.first { $0.identity == otherDevice }?.phase, .manualMacRevoke)

    // A real new grant for the same identity must not resend the old retry
    // with new credentials and must not ask the user to revoke the current device.
    XCTAssertTrue(routing.applyPairingChange(.newGrant, identity: old))
    XCTAssertFalse(routing.applyPairingChange(.newGrant, identity: old))
    XCTAssertNil(routing.retryable(for: old, credentials: .present))
    XCTAssertFalse(routing.entries.contains { $0.identity == old })
    XCTAssertTrue(routing.entries.contains { $0.identity == otherDevice })

    // A new grant for another identity never discards the old identity's retry.
    var otherGrant = G0Transport.FleetPushPendingRevocations()
    otherGrant.recordUnconfirmed(identity: old, host: "old.example", reason: .timeout)
    XCTAssertFalse(otherGrant.applyPairingChange(.newGrant, identity: otherHost))
    XCTAssertEqual(otherGrant.retryable(for: old, credentials: .present)?.identity, old)

    // Routing-only without a paired identity leaves existing entries untouched.
    var unpaired = G0Transport.FleetPushPendingRevocations()
    unpaired.recordUnconfirmed(identity: old, host: "old.example", reason: .timeout)
    XCTAssertFalse(unpaired.applyPairingChange(.routingOnly, identity: nil))
    XCTAssertEqual(unpaired.retryable(for: old, credentials: .present)?.identity, old)
  }
}
