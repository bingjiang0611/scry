#!/usr/bin/env python3
"""Run the production R2 read-only projection with typed catalog/evidence fixtures.

No store/network is mocked into a successful run: Activity evidence is supplied
explicitly. Xcode/device tests cover the actual store-to-view adapter separately.
"""
from pathlib import Path
import argparse
import os
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
parser = argparse.ArgumentParser()
parser.add_argument('--source', type=Path, default=root / 'apps/ios/ScryRemote/HomeSessions.swift')
parser.add_argument('--copy-source', type=Path, default=root / 'apps/ios/ScryRemote/HomeCopy.swift')
args = parser.parse_args()
source = args.source.read_text()
projection = source[source.index('struct HomeSessionCatalog:'):source.index('struct HomeSessions:')]
wire = (root / 'experiments/remote-g0/swift/Sources/RemoteTransport/TransportProjectChat.swift').read_text()
# Compile the same project identifier validation used by the app, without
# launching the transport or compiling the Swift package.
target = wire[wire.index('extension G0Transport {'):wire.index('  public struct ProjectChatTask:')] + '}\n'
copy = args.copy_source.read_text()
fixture = r'''
import Foundation

enum ConnectionCopy {}
enum G0Transport {}
enum HomeTab { case projects, activity }
struct ExecutionTargetScope: Equatable { let id: String; let label: String }
struct Session: Equatable {
  let label: String; let cwd: String; let providerId: String
  let ts: Double; let pinnedAt: Double?; let isActive: Bool
  var projectCwd: String? = nil
  var projectMain: Bool? = nil
  var sessionId: String = ""
  var conversationId: String? = nil
  var externalSessionId: String? = nil
}
enum ExecutionTargetCoordinator {
  struct HomeSession: Equatable, Identifiable {
    let id: String; let session: Session; let scope: ExecutionTargetScope
  }
}
'''
checks = r'''
typealias Row = ExecutionTargetCoordinator.HomeSession
func row(_ id: String, host: String = "host-a", label: String = "Task", cwd: String = "/repo",
         provider: String = "codex", pin: Double? = nil, active: Bool = false, ts: Double = 1,
         project: String? = nil, main: Bool = false, key: String? = nil, conversation: String? = nil,
         native: String? = nil) -> Row {
  Row(id: id, session: Session(label: label, cwd: cwd, providerId: provider, ts: ts, pinnedAt: pin, isActive: active,
                              projectCwd: project, projectMain: main, sessionId: key ?? id,
                              conversationId: conversation, externalSessionId: native),
      scope: .init(id: host, label: "Mac \(host)"))
}
var count = 0
func check(_ value: Bool, _ name: String) {
  guard value else { print("FAIL \(name)"); exit(1) }
  count += 1; print("PASS \(name)")
}
let rows = [row("wait", pin: 2), row("run"), row("old-active", active: true),
            row("ended", ts: 999999), row("pin", pin: 4), row("forwarded", host: "host-b")]
let evidence: [String: HomeSessionCatalog.Activity] = ["wait": .waiting, "run": .running, "ended": .completed]
let catalog = HomeSessionCatalog(rows: rows, query: "", activity: { evidence[$0.id] })
check(catalog.waiting.map(\.id) == ["wait"], "only live question in needs-reply")
check(catalog.running.map(\.id) == ["run"], "no historical active or timestamp inference")
check(catalog.completed.map(\.id) == ["ended"], "only the host-persisted outcome lands in completed")
check(Set(catalog.waiting.map(\.id)).isDisjoint(with: catalog.running.map(\.id)), "waiting is not repeated in running")
check(Set(catalog.completed.map(\.id)).isDisjoint(with: catalog.waiting.map(\.id) + catalog.running.map(\.id)),
      "a live run outranks an earlier ending, so no row is in two activity sections")
check(catalog.pinned.map(\.id) == ["pin", "wait"], "pinned newest first, including waiting")
check(catalog.projects.count == 2, "same cwd on two hosts remains two projects")
check(Set(catalog.projects.map(\.id)).count == 2, "project identity includes scope")
let projectIDs = catalog.projects.flatMap { $0.sessions.map(\.id) }
check(Set(projectIDs).isDisjoint(with: catalog.pinned.map(\.id)), "pinned rows are not duplicated under projects")
check(projectIDs.contains("old-active") && projectIDs.contains("ended"), "historical rows remain accessible in projects")
check(catalog.defaultTab == .activity, "live evidence defaults to activity")
let quiet = HomeSessionCatalog(rows: rows, query: "", activity: { $0.id == "ended" ? .completed : nil })
check(quiet.defaultTab == .projects && quiet.waiting.isEmpty && quiet.running.isEmpty, "no live evidence defaults to projects, even with completions")
check(quiet.completed.map(\.id) == ["ended"], "completions alone fill only their own section")
let searchRows = [row("title", label: "Needle"), row("cwd", cwd: "/NEEDLE"),
                  row("provider", provider: "needle"), row("host", host: "needle"), row("miss")]
let search = HomeSessionCatalog(rows: searchRows, query: "  NEEDLE \n", activity: { _ in .running })
check(search.rows.map(\.id) == ["title", "cwd", "provider", "host"], "search title/cwd/provider/host case-insensitively")
check(search.running.map(\.id) == search.rows.map(\.id), "search filters activity too")
let searchCompleted = HomeSessionCatalog(rows: searchRows, query: "NEEDLE", activity: { _ in .completed })
check(searchCompleted.completed.map(\.id) == searchCompleted.rows.map(\.id), "search filters the completed section too")
let large = HomeSessionCatalog(rows: (0..<45).map { row("\($0)") }, query: "", activity: { _ in .waiting })
check(large.waiting.count == 45, "projection retains overflow for explicit UI count")
let scope = ExecutionTargetScope(id: "host-a", label: "Mac host-a")
let roots = [HomeSessionCatalog.Root(scope: scope, cwd: "/repo", label: "Source"),
             HomeSessionCatalog.Root(scope: scope, cwd: "/empty", label: "Fresh")]
let withRoots = HomeSessionCatalog(rows: [
  row("main", pin: 9, main: true), row("pinned-only", cwd: "/pinned", pin: 3),
  row("checkout", cwd: "/sandbox/checkout", project: "/repo"),
  row("other", host: "host-b", main: true)
], query: "", roots: roots) { _ in nil }
check(withRoots.projects.count == 4, "empty, pinned-only and other-host projects stay accessible")
check(withRoots.rows.map(\.id) == ["pinned-only", "checkout"], "project main does not appear as a duplicate session")
check(withRoots.pinned.map(\.id) == ["pinned-only"], "ordinary pinned rows still open directly")
let mainID = "6542728e-d179-4604-a918-e3d3407ec551"
let otherID = "34ebed2a-300b-42bc-811c-4b03de9abe69"
let liveMains = HomeSessionCatalog(rows: [
  row("ask", pin: 9, main: true, key: mainID, conversation: mainID, native: "provider-A"),
  row("processing", host: "host-b", main: true, key: otherID, conversation: otherID, native: "provider-B")
], query: "", roots: roots) { $0.id == "ask" ? .waiting : .running }
check(liveMains.waiting.map(\.id) == ["ask"], "project main waiting for an answer remains in Activity")
check(liveMains.running.map(\.id) == ["processing"], "another machine's project main remains in Running")
check(liveMains.defaultTab == .activity, "only project-main activity still chooses Activity")
check(liveMains.hasSessions, "a late first catalog of only active mains resolves the default tab")
let opened = liveMains.activityRoot(liveMains.waiting[0])
check(opened?.scope == scope && opened?.label == "Source" && opened?.cwd == "/repo" &&
      opened?.target == G0Transport.ProjectChatTarget(rootId: mainID, conversationId: mainID),
      "pending question opens the original project identity, not the Provider session")
let forwarded = liveMains.activityRoot(liveMains.running[0])
check(forwarded?.scope.id == "host-b" && forwarded?.cwd == "/repo" &&
      forwarded?.target == G0Transport.ProjectChatTarget(rootId: otherID, conversationId: otherID),
      "same-path running row stays on its execution host")
check(liveMains.projects.allSatisfy { $0.root.target == nil }, "explicit project names still resolve their own current main")
let completedMain = row("completed-main", main: true, key: mainID, conversation: mainID)
let completedOnly = HomeSessionCatalog(rows: [completedMain], query: "") { _ in .completed }
check(completedOnly.completed == [completedMain] && completedOnly.defaultTab == .projects &&
      completedOnly.activityRoot(completedMain)?.target?.rootId == mainID,
      "completed main opens by its proven project ID without borrowing a native ID")
check(liveMains.activityRoot(row("native-only", main: true, native: mainID)) == nil &&
      liveMains.activityRoot(row("bad", main: true, key: mainID, conversation: otherID)) == nil &&
      liveMains.activityRoot(row("bad-id", main: true, conversation: "bad-id")) == nil &&
      liveMains.activityRoot(row("ordinary", key: mainID, conversation: mainID)) == nil,
      "unverified and ordinary rows never manufacture a project destination")
check(liveMains.rows.isEmpty && liveMains.pinned.isEmpty && liveMains.projects.allSatisfy { $0.sessions.isEmpty },
      "live project mains are not ordinary or pinned threads")
let filteredMains = HomeSessionCatalog(rows: liveMains.waiting + liveMains.running, query: "host-b") { _ in .running }
check(filteredMains.running.map(\.id) == ["processing"], "host search filters activity for identical project paths")
let mainByLabel = row("needle-main", label: "InFlight", main: true, key: mainID, conversation: mainID)
for term in ["inflight", "codex"] {
  let matched = HomeSessionCatalog(rows: [mainByLabel], query: term) { _ in .waiting }
  check(matched.projects.isEmpty, "hidden project conversation cannot create an unrelated project for " + term)
  check(matched.waiting == [mainByLabel] && matched.activityRoot(mainByLabel)?.target?.rootId == mainID,
        "matching project conversation remains actionable in activity for " + term)
}
let matchedByRoot = HomeSessionCatalog(rows: [mainByLabel], query: "source", roots: roots) { _ in .waiting }
check(matchedByRoot.projects.map(\.label) == ["Source"], "searching by the project label still opens its main conversation")
let idleMain = HomeSessionCatalog(rows: [row("idle-main", active: true, main: true)], query: "") { _ in nil }
check(idleMain.waiting.isEmpty && idleMain.running.isEmpty && idleMain.defaultTab == .projects,
      "a project catalog flag alone never proves a live run")
let repo = withRoots.projects.first { $0.cwd == "/repo" && $0.scope == scope }
check(repo?.label == "Source" && repo?.sessions.first?.session.cwd == "/sandbox/checkout",
      "the project owns the group without changing its worktree session cwd")
let empty = HomeSessionCatalog(rows: [], query: "fresh", roots: roots) { _ in nil }
check(empty.projects.map(\.cwd) == ["/empty"], "authorized projects remain searchable before their first run")
check(ConnectionCopy.sectionCompleted == "已完成", "completed section title comes from the copy module")
// Expected values follow Mac relTime: choose the unit before rounding.
// In particular, 23.6 hours stays 24h, and 6.9 days stays 7d.
let now = 1_800_000_000_000.0
let timeCases: [(Double, String)] = [
  (-60, "1m"), (0, "1m"), (59 * 60, "59m"), (59.5 * 60, "60m"),
  (3_600, "1h"), (23.6 * 3_600, "24h"), (24 * 3_600, "1d"),
  (6.9 * 86_400, "7d"), (7 * 86_400, "1w"), (29 * 86_400, "4w"),
  (30 * 86_400, "1mo"), (45 * 86_400, "2mo")
]
for (seconds, expected) in timeCases {
  check(ConnectionCopy.relTime(now - seconds * 1_000, now: now) == expected,
        "relTime \(seconds)s → \(expected)")
}
print("\(count) R2 projection/time checks passed")
'''

# The live-run priority lives in the view's `candidate`, outside the extracted
# projection, so assert its source order directly: a session with a live run must
# be classified before its persisted ending is consulted, otherwise the same
# session would sit in 进行中 and 已完成 at once.
candidate = source[source.index('private var candidate: HomeSessionCatalog {')
                  :source.index('private var catalog: HomeSessionCatalog { displayed')]
live_probe = candidate.index('store.liveRun(')
ending_probe = candidate.index('turnOutcome == .completed')
assert live_probe < ending_probe, 'candidate must consult liveRun before the persisted outcome'
assert candidate.count('turnOutcome == .completed') == 1, 'completion is decided in exactly one place'
assert '.waiting : .running' in candidate[live_probe:ending_probe], 'a live run still splits into waiting/running'
with tempfile.TemporaryDirectory(prefix='scry-home-sections-') as tmp:
    tmp = Path(tmp)
    main = tmp / 'main.swift'
    main.write_text(fixture + target + projection + copy + checks)
    binary = tmp / 'home-sections'
    subprocess.run(['xcrun', 'swiftc', str(main), '-o', str(binary)], check=True)
    subprocess.run(['codesign', '--force', '--sign', os.environ.get('SCRY_IOS_CHECK_SIGN_IDENTITY', '-'), str(binary)], check=True)
    subprocess.run([str(binary)], check=True)
