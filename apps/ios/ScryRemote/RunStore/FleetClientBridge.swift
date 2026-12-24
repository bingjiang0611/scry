import Foundation

// The paired run client already speaks the authenticated Fleet exchange; the
// store depends on the protocol so its write/unknown-outcome logic is testable
// without a live host.
extension RemoteRunClient: FleetTransport {}
