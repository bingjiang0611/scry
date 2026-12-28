"""Run the iPhone push controller with in-memory platform and transport boundaries."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
app = root / 'apps/ios/ScryRemote'
transport = root / 'experiments/remote-g0/swift/Sources/RemoteTransport/FleetPush.swift'
fixture = Path(__file__).with_suffix('.swift')

with tempfile.TemporaryDirectory(prefix='scry-push-isolation-') as directory:
    tmp = Path(directory)
    # Use the production delegate, controller, connection store and push-state
    # rules. The fixture supplies UIKit, keychain and network boundaries.
    controller = tmp / 'PushRegistration.swift'
    source = (app / controller.name).read_text()
    for module in ('UIKit', 'UserNotifications', 'RemoteTransport'):
        source = source.replace(f'import {module}\n', '')
    controller.write_text('import Foundation\n' + source)
    binary = tmp / 'check-push'
    failed = 0
    for debug in (True, False):
        print('DEBUG' if debug else 'Without DEBUG', flush=True)
        flags = ['-D', 'DEBUG'] if debug else []
        subprocess.run(['xcrun', 'swiftc', '-parse-as-library', '-swift-version', '5', *flags,
                        str(controller), str(app / 'RemoteConnection.swift'), str(transport),
                        str(fixture), '-o', str(binary)], check=True)
        subprocess.run(['codesign', '--force', '--sign', '-', str(binary)], check=True)
        subprocess.run(['codesign', '--verify', '--strict', str(binary)], check=True)
        cases = [([], 'live'), (['--opted-in'], 'live'), (['-uiPreview'], 'isolated' if debug else 'live')]
        if debug:
            cases += [([flag], 'isolated') for flag in ('-selfTest', '-historyCacheTest', '-catalogRefreshChecks')]
            cases += [(['-uiPreview', '-uiMockData', '-route', 'settings', '--opted-in'], 'isolated'),
                      (['-runProbe'], 'live'), (['-liveProviderProbe'], 'live')]
        for arguments, mode in cases:
            failed += subprocess.run([str(binary), mode, *arguments], check=False).returncode != 0
    raise SystemExit(int(failed != 0))
