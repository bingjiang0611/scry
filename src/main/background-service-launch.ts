import type { BackgroundServiceRuntimeNotice } from '../shared/background-service'
import type { LoginStartMutationResult } from '../daemon/login-start'

// Coordinates launching the background service through the OS service manager when
// login-start is installed, falling back to direct supervisor spawn on failure or
// ready-timeout (P5-headless-host §2.4). Free of Electron so it can be unit-tested.

export type LaunchStepResult = { status: 'started' | 'already-running' | 'failed'; reason?: string }
export type ServiceLaunchFallback = NonNullable<BackgroundServiceRuntimeNotice['serviceLaunchFallback']>

export interface ServiceLaunchControllerDeps {
  canLaunchViaService(): boolean
  startViaService(): Promise<LoginStartMutationResult>
  spawnDirect(): LaunchStepResult
  onFallback?: (fallback: ServiceLaunchFallback) => void
}

export interface ServiceLaunchController {
  launch(): Promise<LaunchStepResult>
  fallbackAfterTimeout(): Promise<LaunchStepResult>
  usedServiceManager(): boolean
}

export function createServiceLaunchController(deps: ServiceLaunchControllerDeps): ServiceLaunchController {
  let usedService = false

  return {
    async launch(): Promise<LaunchStepResult> {
      usedService = false
      if (deps.canLaunchViaService()) {
        const started = await deps.startViaService()
        if (started.ok) {
          usedService = true
          return { status: 'started' }
        }
        deps.onFallback?.({
          reason: started.reason,
          ...(started.exitCode !== undefined ? { exitCode: started.exitCode } : {})
        })
      }
      return deps.spawnDirect()
    },
    async fallbackAfterTimeout(): Promise<LaunchStepResult> {
      if (!usedService) return { status: 'failed', reason: 'daemon_ready_timeout' }
      usedService = false
      deps.onFallback?.({ reason: 'login_start_service_ready_timeout' })
      return deps.spawnDirect()
    },
    usedServiceManager: () => usedService
  }
}
