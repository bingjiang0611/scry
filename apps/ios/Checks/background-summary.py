#!/usr/bin/env python3
"""Compile the production conversation background summary copy; no Provider/network."""
from pathlib import Path
import argparse
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--source', type=Path, default=root / 'apps/ios/ScryRemote/ConversationCopy.swift')
args = parser.parse_args()
source = args.source.read_text()
connection = (root / 'apps/ios/ScryRemote/ConnectionCopy.swift').read_text()
provider_label = connection[connection.index('  private static let providerNames'):connection.index('  static let moreRows')]
checks = r'''
var count = 0
func check(_ condition: Bool, _ label: String) {
  guard condition else { print("FAIL \(label)"); exit(1) }
  count += 1; print("PASS \(label)")
}
check(ConversationCopy.background(source: "pi", count: 2, state: "working", names: ["worker", "tests", "extra"], truncated: false) == "Pi 后台任务 2 个 · 运行中：worker、tests…", "Pi keeps its brand label and name truncation")
check(ConversationCopy.background(source: "rotom", count: 1, state: "waiting", names: ["worker"], truncated: false) == "Rotom 后台任务 1 个 · 等待中：worker", "Rotom background is attributed to Rotom")
check(ConversationCopy.background(source: "rotom", count: 1, state: "inactive", names: [], truncated: false) == "Rotom 后台任务 1 个 · 已停止", "inactive state remains stopped without task names")
check(ConversationCopy.background(source: "rotom", count: 2, state: "working", names: ["a"], truncated: true) == "Rotom 后台任务 2 个 · 运行中：a…", "truncated flag marks the shown subset")
check(ConversationCopy.background(source: "unknown", count: 1, state: "working", names: [], truncated: false) == "unknown 后台任务 1 个 · 运行中", "provider id outside the brand map stays raw")
print("\(count) background summary checks passed")
'''
with tempfile.TemporaryDirectory(prefix='scry-background-summary-') as temporary:
    main = Path(temporary) / 'main.swift'
    main.write_text('import Foundation\nenum ConnectionCopy {\n' + provider_label + '}\n' +
                    source[source.index('enum ConversationCopy {'):] + checks)
    subprocess.run(['swift', str(main)], check=True)

presentation = (root / 'apps/ios/ScryRemote/SessionTranscriptPresentation.swift').read_text()
transcript = (root / 'apps/ios/ScryRemote/SessionTranscriptView.swift').read_text()
assert 'ConversationCopy.background(source: background.source,' in presentation
assert 'BackgroundSummary(background: background)' in transcript
assert 'PiBackgroundSummary' not in presentation and 'PiBackgroundSummary' not in transcript
print('PASS background summary passes the host source into the brand label')
