import type { ProviderId } from '../../shared/provider'
import type { CallerResolution, McpBaseServerOptions } from './base-server'
import { createCapabilitiesToolGroup } from './groups/capabilities'
import { createSessionToolGroup } from './groups/session'
import type { SessionMessageCommands } from './groups/session-ports'
import {
  createSessionToolSource,
  type SessionSourceBodies,
  type SessionSourceCommit,
  type SessionSourceOptions
} from './groups/session-source'
import type { SessionCredentialRegistry } from './session-credential-registry'
import { createToolGroupRegistry, type AgentCallerIdentity, type ToolGroupRegistry } from './tool-group'

/**
 * W32-C: the one place that turns the session group and the capabilities group into something the
 * base endpoint can serve. It passes the request's credential to B's registry, then asks A whose run
 * is calling; C supplies the read snapshot and the group registration and decides nothing about
 * permission. A missing attribution is `no_active_run`, never a guessed identity.
 */
export interface AgentCallerAttribution {
  runId: string
  hop: number
  grantId: string
}

export interface SessionWiringDeps {
  registry: SessionCredentialRegistry
  /** A owns attribution: credential scope → the live run, hop and grant behind this call. */
  attribute: (input: { sessionKey: string; providerSessionKey: string; providerId: ProviderId }) => AgentCallerAttribution | undefined
  db: SessionSourceOptions['db']
  commit: SessionSourceCommit
  bodies?: SessionSourceBodies
  commands: SessionMessageCommands
  orchestration: () => { available: boolean; reason?: string }
}

export interface SessionWiring {
  groups: ToolGroupRegistry
  resolveCaller: NonNullable<McpBaseServerOptions['resolveCaller']>
}

export function createSessionWiring(deps: SessionWiringDeps): SessionWiring {
  const groups: ToolGroupRegistry = createToolGroupRegistry()
  const source = createSessionToolSource({
    db: deps.db,
    commit: deps.commit,
    ...(deps.bodies ? { bodies: deps.bodies } : {})
  })
  groups.register(createSessionToolGroup({ source, commands: deps.commands }))
  groups.register(createCapabilitiesToolGroup({ orchestration: deps.orchestration, groups: () => groups.list() }))

  return {
    groups,
    resolveCaller({ credential }): CallerResolution {
      const record = deps.registry.resolve(credential)
      if (!record) return { ok: false, code: 'unknown_credential' }
      const attribution = deps.attribute({
        sessionKey: record.sessionKey,
        providerSessionKey: record.providerSessionKey,
        providerId: record.providerId
      })
      if (!attribution) return { ok: false, code: 'no_active_run' }
      const caller: AgentCallerIdentity = {
        sessionKey: record.sessionKey,
        providerSessionKey: record.providerSessionKey,
        providerId: record.providerId,
        runId: attribution.runId,
        hop: attribution.hop,
        grantId: attribution.grantId
      }
      return { ok: true, caller, groups: record.groups }
    }
  }
}
