#!/usr/bin/env python3
"""Run the native store/cache checks on macOS; no simulator, phone or credentials."""
from pathlib import Path
import os
import subprocess
import tempfile
import shlex
import argparse

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--check', choices=['catalog-refresh', 'observation'], default='catalog-refresh')
parser.add_argument('--require-isolation', action='store_true')
args = parser.parse_args()
check = args.check

root = Path(__file__).resolve().parents[3]
package = root / 'experiments/remote-g0/swift'
subprocess.run(['swift', 'build', '--package-path', str(package), '--product', 'scry-remote-probe', '-j', '4'], check=True)
build = Path(subprocess.check_output(['swift', 'build', '--package-path', str(package), '--show-bin-path'], text=True).strip())
def link_file_list(build_root: Path, build: Path, product: str) -> Path:
    # Classic SwiftPM writes <product>.product/Objects.LinkFileList; the XCBuild layout that
    # current toolchains use writes <product>.LinkFileList under Intermediates.noindex.
    for pattern in (f'{product}.LinkFileList', f'{product}.product/Objects.LinkFileList'):
        found = sorted(build_root.glob(f'**/{pattern}'), key=lambda path: path.stat().st_mtime, reverse=True)
        # The configuration and architecture this build selected own the list; a sibling under
        # another build directory is a different product, not a newer one.
        selected = build.resolve()
        for path in found:
            if str(path.resolve()).startswith(str(selected) + os.sep):
                return path
        if found:
            return found[0]
    raise SystemExit(f'no link file list for {product} under {build_root}')


def defines_main(object_file: str) -> bool:
    symbols = subprocess.run(['nm', '-g', '-j', object_file], capture_output=True, text=True, check=True).stdout
    return '_main' in symbols.split()

link_files = shlex.split(link_file_list(package / '.build', build, 'scry-remote-probe').read_text())
# The check supplies its own entry point; keep the package's libraries and drop the probe's main.
objects = [file for file in link_files if not defines_main(file)]
module_maps = list(build.glob('*.build/module.modulemap'))
# XCBuild writes each Clang target's map into GeneratedModuleMaps instead.
module_maps += [path for generated in (package / '.build').glob('**/GeneratedModuleMaps') for path in sorted(generated.glob('*.modulemap'))]
for path in [
    'swift-nio/Sources/CNIOWindows/include/module.modulemap',
    'swift-nio-ssl/Sources/CNIOBoringSSL/include/module.modulemap',
    'swift-crypto/Sources/CCryptoBoringSSL/include/module.modulemap',
    'swift-crypto/Sources/CCryptoBoringSSLShims/include/module.modulemap',
    'swift-system/Sources/CSystem/include/module.modulemap',
    'swift-atomics/Sources/_AtomicsShims/include/module.modulemap',
]:
    module_maps.append(package / '.build/checkouts' / path)
app = root / 'apps/ios/ScryRemote'
sources = [app / (name + '.swift') for name in ('RemoteSessionRegistry', 'RemoteHistoryCache', 'RemoteConnection',
           'RemoteKeychain', 'RemotePairingClient', 'PairingCode', 'AppModel', 'HomeCopy', 'ConnectionCopy',
           'ExecutionTargetCoordinator', 'ExecutionTargetErrorPolicy', 'ConversationCopy')]
# The run store is one type split across RunStore/. RemoteSelfTest* builds screenshot fixtures
# with UIKit, which a macOS command-line check cannot import; nothing here calls them.
sources += sorted(path for path in (app / 'RunStore').glob('*.swift') if not path.name.startswith('RemoteSelfTest'))
sources += [app / 'Fleet/FleetCopy.swift', app / 'Fleet/FleetModels.swift']
with tempfile.TemporaryDirectory(prefix='scry-catalog-binary-') as temporary:
    executable = Path(temporary) / 'catalog-refresh-checks'
    # Classic SwiftPM keeps .swiftmodule files in Modules/; the XCBuild layout keeps them next to
    # the product. Pass whichever directory exists.
    command = ['xcrun', 'swiftc', '-D', 'DEBUG', '-swift-version', '5', '-parse-as-library']
    command += [arg for directory in (build / 'Modules', build) if directory.is_dir() for arg in ('-I', str(directory))]
    if args.require_isolation:
        command += ['-D', 'REQUIRE_ISOLATION']
    for module_map in module_maps:
        assert module_map.is_file(), module_map
        command += ['-Xcc', '-fmodule-map-file=' + str(module_map)]
    # Compile the exact turn/status declarations used by existing self-tests.
    components = (root / 'apps/ios/ScryRemote/ConversationTurns.swift').read_text()
    views = (root / 'apps/ios/ScryRemote/Components.swift').read_text()
    view_models = Path(temporary) / 'ReferencedViewModels.swift'
    view_models.write_text('import SwiftUI\n' +
        views[views.index('struct TurnOutcomeNote:'):views.index('struct TurnUserBubble:')] +
        components[components.index('struct SessionStatusLine {'):])
    home = (root / 'apps/ios/ScryRemote/CatalogRefreshFeedback.swift').read_text()
    details_snapshot = Path(temporary) / 'CatalogRefreshDetailsSnapshot.swift'
    details_snapshot.write_text('import Foundation\n' +
        home[home.index('struct CatalogRefreshDetailsSnapshot:'):home.index('struct CatalogRefreshBanner:')])
    # AppModel only needs the push lifecycle methods here; UIKit/APNs itself is
    # not part of a macOS command-line check. Pairing checks still exercise the
    # real AppModel, coordinator, store and history cache.
    pairing_stubs = Path(temporary) / 'PairingCheckStubs.swift'
    pairing_stubs.write_text('''import Foundation
import RemoteTransport

@MainActor
final class PushRegistrationController {
  static let shared = PushRegistrationController()
  init(defaults: UserDefaults = .standard, keychain: RemoteKeychain = RemoteKeychain(),
       connections: RemoteConnectionStore = RemoteConnectionStore()) {
    _ = defaults; _ = keychain; _ = connections
  }
  func connectionChanged(_ change: G0Transport.FleetPushPairingChange) {}
  func revokeBeforeUnpair() async -> G0Transport.FleetPushRevocationResult { .notNeeded }
  func resetForUnpair() {}
}
''')
    command += [str(details_snapshot), str(pairing_stubs)]
    command += [str(source) for source in sources]
    command += [str(app / 'Theme.swift'), str(view_models), str(Path(__file__).with_name(f'{check}.swift'))]
    command += [*objects, '-o', str(executable)]
    compiled = subprocess.run(command, cwd=root)
    if compiled.returncode:
        raise SystemExit(compiled.returncode)
    identity = os.environ.get('SCRY_IOS_CHECK_SIGN_IDENTITY', '-')
    subprocess.run(['codesign', '--force', '--sign', identity, str(executable)], check=True)
    subprocess.run(['codesign', '--verify', '--strict', str(executable)], check=True)
    raise SystemExit(subprocess.run([str(executable), '-catalogRefreshChecks'], cwd=root).returncode)
