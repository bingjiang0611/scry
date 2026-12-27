#if DEBUG
import Foundation

// The first pause reaches the host, but only the retry receives its receipt.
// A later Mac edit is visible only through a fresh list request.
actor FleetSchedulePreview: FleetTransport {
  private let completed: Bool
  private var firstPause: Data?

  init?() {
    let arguments = ProcessInfo.processInfo.arguments
    guard arguments.contains("-uiPreview"), arguments.contains("-uiMockFleet") else { return nil }
    completed = arguments.contains("-uiFleetCompleted")
  }

  private func plan(_ state: String, revision: Int, name: String) -> String {
    """
    {"id":"sample","revision":\(revision),"state":"\(state)","name":"\(name)","prompt":"检查",
     "trigger":{"kind":"interval","everyMs":3600000,"anchorAt":0},
     "workspace":{"kind":"git_repo","repository":"example.org/project"},
     "models":{"preferred":{"provider":"codex","model":"test-model"}}}
    """
  }

  func fleet(_ request: Data, write: Bool) async throws -> Data {
    let payload = try JSONSerialization.jsonObject(with: request) as? [String: Any]
    switch (payload?["op"] as? String, write) {
    case ("schedule.list", false):
      let state = completed ? "completed" : "active"
      if let filter = payload?["state"] as? String, filter != "all", filter != state {
        return Data(#"{"schedules":[],"total":0}"#.utf8)
      }
      let schedule = firstPause == nil
        ? plan(state, revision: 1, name: "工作区日检")
        : plan("active", revision: 3, name: "Mac 更新的日检")
      return Data(#"{"schedules":[\#(schedule)],"total":1}"#.utf8)
    case ("schedule.update", true) where !completed:
      guard payload?["scheduleId"] as? String == "sample",
            (payload?["patch"] as? [String: Any])?["state"] as? String == "paused" else {
        throw FleetTransportError.host(code: "invalid_request")
      }
      guard let firstPause else {
        self.firstPause = request
        throw FleetTransportError.transport("lost receipt")
      }
      guard firstPause == request else { throw FleetTransportError.host(code: "idempotency_conflict") }
      let receipt = plan("paused", revision: 2, name: "工作区日检")
      return Data(#"{"schedule":\#(receipt)}"#.utf8)
    default:
      throw FleetTransportError.host(code: "invalid_request")
    }
  }
}
#endif
