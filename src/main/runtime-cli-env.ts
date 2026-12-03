import type { ProviderId } from '../shared/provider.js'
import { sanitizeProviderEnv } from './provider-environment'

/**
 * The environment every Provider child process inherits from Scry.
 *
 * Scry no longer resolves, pins or ships a recorder CLI: the workspace's own hooks resolve their
 * own executable. Only the launch-origin marker and the P5 host boundary stay.
 */
export function buildRuntimeCliEnv(
  runtimeBase: Record<string, string>,
  providerId?: ProviderId
): Record<string, string> {
  return sanitizeProviderEnv({
    ...runtimeBase,
    // P5-host-security §4.2: marks Provider child processes so compliant Agents cannot run `scry-host approve`.
    SCRY_HOST_CHILD: 'run',
    PATH: runtimeBase.PATH ?? process.env.PATH ?? ''
  }, providerId)
}