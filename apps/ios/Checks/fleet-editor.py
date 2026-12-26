#!/usr/bin/env python3
"""Exercise FleetEditorState's prefer machine order against a decoded host fixture.

Compiles the production FleetEditor.swift, FleetModels.swift and FleetCopy.swift
unmodified against a RemoteTransport module built from the real FleetCron.swift
(the only missing declaration is an empty G0Transport namespace). No SwiftUI
runtime, network or host is involved.
"""
from pathlib import Path
import os
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
fleet = root / 'apps/ios/ScryRemote/Fleet'
transport = root / 'experiments/remote-g0/swift/Sources/RemoteTransport'

fixture = r'''
import Foundation
import RemoteTransport

func decodeSchedule(placement: String) throws -> FleetSchedule {
  let json = """
  {
    "id": "sched-1", "state": "active", "revision": 7,
    "origin": {"kind": "test"}, "createdAt": 1, "updatedAt": 2, "nextRunAt": null,
    "name": "原名称", "prompt": "运行任务",
    "trigger": {"kind": "cron", "expression": "0 9 * * *", "timezone": "Asia/Shanghai"},
    "workspace": {"kind": "git_repo", "repository": "github.com/acme/scry"},
    "placement": \(placement),
    "strict": false,
    "models": {"preferred": {"provider": "claude", "model": "sonnet"}, "fallbacks": []},
    "notification": {"policy": "failure", "channels": ["center"]},
    "overlap": "skip",
    "dependsOn": []
  }
  """
  return try JSONDecoder().decode(FleetSchedule.self, from: Data(json.utf8))
}

func draft(_ editor: FleetEditorState) throws -> ScheduleDraft {
  try editor.validatedDraft().get()
}

func encodedPlacement(_ patch: SchedulePatch) -> (mode: String?, machineIds: [String])? {
  guard let data = try? JSONEncoder().encode(patch),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let placement = object["placement"] as? [String: Any] else { return nil }
  return (placement["mode"] as? String, placement["machineIds"] as? [String] ?? [])
}

var checks: [(String, Bool)] = []
func check(_ name: String, _ condition: Bool) { checks.append((name, condition)) }

do {
  // Host-loaded order is deliberately non-lexicographic and includes a duplicate.
  let loaded = try decodeSchedule(
    placement: #"{"mode":"prefer","machineIds":["mac3","mac1","mac3","mac2"]}"#)
  var editor = FleetEditorState(schedule: loaded)
  check("load.keepsNonLexicographicOrderAndDedupes",
        editor.machineIds == ["mac3", "mac1", "mac2"])

  // Editing an unrelated field and saving must keep the loaded priority order.
  editor.name = "改标题后的计划"
  let saved = try draft(editor)
  check("save.afterTitleEditPreservesPreferOrder",
        saved.placement == .prefer(machineIds: ["mac3", "mac1", "mac2"]))
  check("save.keepsEditedTitle", saved.name == "改标题后的计划")
  let wire = encodedPlacement(try editor.validatedPatch().get())
  check("save.encodesPreferOrderOnWire",
        wire?.mode == "prefer" && wire?.machineIds == ["mac3", "mac1", "mac2"])

  // Manual add/remove: selecting appends, removing drops, reselecting appends again.
  editor.toggleMachine("mac1")
  check("toggle.removeDropsFromPriority", editor.machineIds == ["mac3", "mac2"])
  editor.toggleMachine("mac1")
  check("toggle.reselectAppendsToEnd", editor.machineIds == ["mac3", "mac2", "mac1"])
  editor.toggleMachine("mac4")
  check("toggle.addAppendsToEnd", editor.machineIds == ["mac3", "mac2", "mac1", "mac4"])
  check("save.afterManualTogglesKeepsOrder",
        try draft(editor).placement == .prefer(machineIds: ["mac3", "mac2", "mac1", "mac4"]))
  editor.toggleMachine("mac3")
  editor.toggleMachine("mac2")
  check("save.afterRemovalsKeepsOrder",
        try draft(editor).placement == .prefer(machineIds: ["mac1", "mac4"]))

  // Fixed keeps membership semantics and its stable sorted wire order.
  let fixedLoaded = try decodeSchedule(
    placement: #"{"mode":"fixed","machineIds":["mac3","mac1"]}"#)
  var fixedEditor = FleetEditorState(schedule: fixedLoaded)
  check("fixed.loadPreservesMembers", Set(fixedEditor.machineIds) == ["mac1", "mac3"])
  check("fixed.saveKeepsSortedWireOrder",
        try draft(fixedEditor).placement == .fixed(machineIds: ["mac1", "mac3"]))
  fixedEditor.toggleMachine("mac3")
  fixedEditor.toggleMachine("mac3")
  check("fixed.toggleKeepsMembership",
        try draft(fixedEditor).placement == .fixed(machineIds: ["mac1", "mac3"]))

  // Auto ignores selection and stays auto.
  let autoLoaded = try decodeSchedule(placement: #"{"mode":"auto"}"#)
  var autoEditor = FleetEditorState(schedule: autoLoaded)
  check("auto.loadClearsMachines", autoEditor.machineIds.isEmpty)
  autoEditor.toggleMachine("mac2")
  check("auto.saveStaysAuto", try draft(autoEditor).placement == .auto)

  // Switching fixed to prefer keeps the single ordered source instead of
  // re-sorting the host's list; reselecting then appends to the end.
  let switchedLoaded = try decodeSchedule(
    placement: #"{"mode":"fixed","machineIds":["mac3","mac1"]}"#)
  var switchedEditor = FleetEditorState(schedule: switchedLoaded)
  switchedEditor.placementMode = .prefer
  check("modeSwitch.fixedToPreferKeepsOrderedState",
        try draft(switchedEditor).placement == .prefer(machineIds: ["mac3", "mac1"]))
  switchedEditor.toggleMachine("mac3")
  switchedEditor.toggleMachine("mac3")
  check("modeSwitch.reselectAppendsToEnd",
        try draft(switchedEditor).placement == .prefer(machineIds: ["mac1", "mac3"]))
} catch {
  print("FAIL unexpected error: \(error)")
  exit(1)
}

for (name, passed) in checks {
  print("\(passed ? "PASS" : "FAIL") \(name)")
}
let failures = checks.filter { !$0.1 }.count
print("Fleet editor machine-order checks: \(checks.count), failures: \(failures)")
exit(failures == 0 ? 0 : 1)
'''

with tempfile.TemporaryDirectory(prefix='scry-fleet-editor-') as directory:
    tmp = Path(directory)
    (tmp / 'G0Transport.swift').write_text('public enum G0Transport {}\n')
    subprocess.run(
        ['xcrun', 'swiftc', '-emit-module', '-emit-library', '-module-name', 'RemoteTransport',
         str(tmp / 'G0Transport.swift'), str(transport / 'FleetCron.swift'),
         '-emit-module-path', str(tmp / 'RemoteTransport.swiftmodule'),
         '-o', str(tmp / 'libRemoteTransport.dylib')],
        check=True,
    )
    main = tmp / 'main.swift'
    main.write_text(fixture)
    binary = tmp / 'fleet-editor'
    subprocess.run(
        ['xcrun', 'swiftc', '-I', str(tmp), '-L', str(tmp), '-lRemoteTransport',
         '-Xlinker', '-rpath', '-Xlinker', str(tmp),
         str(fleet / 'FleetEditor.swift'), str(fleet / 'FleetModels.swift'),
         str(fleet / 'FleetCopy.swift'), str(main),
         '-o', str(binary)],
        check=True,
    )
    subprocess.run(
        ['codesign', '--force', '--sign', os.environ.get('SCRY_IOS_CHECK_SIGN_IDENTITY', '-'),
         str(binary)],
        check=True,
    )
    subprocess.run([str(binary)], check=True)
