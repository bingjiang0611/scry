#!/usr/bin/env python3
"""Exercise the production FleetStore provider cache through a fake transport.

Compiles FleetStore.swift, FleetModels.swift and FleetCopy.swift unmodified
against the real RemoteTransport FleetLocalState rules plus an empty
G0Transport namespace. No SwiftUI, network, host or device is involved.
"""
from pathlib import Path
import os
import subprocess
import tempfile

root = Path(__file__).resolve().parents[3]
app = root / 'apps/ios/ScryRemote'
transport = root / 'experiments/remote-g0/swift/Sources/RemoteTransport'

with tempfile.TemporaryDirectory(prefix='scry-fleet-provider-refresh-') as directory:
    tmp = Path(directory)
    (tmp / 'G0Transport.swift').write_text('public enum G0Transport {}\n')
    subprocess.run(
        ['xcrun', 'swiftc', '-emit-module', '-emit-library', '-parse-as-library',
         '-module-name', 'RemoteTransport',
         str(transport / 'FleetLocalState.swift'), str(tmp / 'G0Transport.swift'),
         '-emit-module-path', str(tmp / 'RemoteTransport.swiftmodule'),
         '-o', str(tmp / 'libRemoteTransport.dylib')],
        check=True,
    )
    binary = tmp / 'fleet-provider-refresh'
    subprocess.run(
        ['xcrun', 'swiftc', '-swift-version', '5', '-parse-as-library',
         '-I', str(tmp), '-L', str(tmp), '-lRemoteTransport',
         '-Xlinker', '-rpath', '-Xlinker', str(tmp),
         str(app / 'RunStore/FleetStore.swift'),
         str(app / 'Fleet/FleetCopy.swift'),
         str(app / 'Fleet/FleetModels.swift'),
         str(Path(__file__).with_name('fleet-provider-refresh.swift')),
         str(Path(__file__).with_name('fleet-write-receipts.swift')),
         '-o', str(binary)],
        check=True,
    )
    subprocess.run(
        ['codesign', '--force', '--sign', os.environ.get('SCRY_IOS_CHECK_SIGN_IDENTITY', '-'),
         str(binary)],
        check=True,
    )
    subprocess.run(['codesign', '--verify', '--strict', str(binary)], check=True)
    raise SystemExit(subprocess.run([str(binary)], check=False).returncode)
