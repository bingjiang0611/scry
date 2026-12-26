import { join } from 'node:path'
import { beforeAll } from 'vitest'
import { RUNTIME_CACHE } from './abi.mjs'
import { ensureRepoDirectory, withFileLock } from './registry.mjs'
import { prepareElectronRuntimeRoot } from './runtime-env.mjs'

// The two real CLI suites share the checkout's Electron build and native cache.
// Serialize only fixture preparation. Production ABI switches must still fail on contention.
export function useRuntimeFixture(repoRoot: string): void {
  const timeout = 180_000
  beforeAll(async () => {
    const cache = ensureRepoDirectory(repoRoot, RUNTIME_CACHE)
    await withFileLock(join(cache, 'vitest-runtime.lock'), () => prepareElectronRuntimeRoot(repoRoot), { waitMs: timeout })
  }, timeout)
}
