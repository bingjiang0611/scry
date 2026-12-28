import { MCP_SERVER_NAME } from '../../daemon/mcp/base-server'
import type { ProviderId } from '../../shared/provider'

/**
 * How the orchestration tools reach one Provider session (design §5). The tier is a
 * property of the Provider, not a choice: argv is never used, memory comes first,
 * and a private 0600 file is the fallback where the Provider only accepts a path.
 *
 * One injection exists per Provider session, so the credential can outlive a single
 * run and the Provider process can be reused across turns. `dispose` deletes what it
 * wrote and revokes that session's credential; it is idempotent because a release and
 * an App exit may both reach it.
 */

export type InjectionTier = 'in-memory' | 'env' | 'private-file'

export const INJECTION_TIER: Readonly<Record<ProviderId, InjectionTier>> = {
  claude: 'in-memory',
  codex: 'in-memory',
  antigravity: 'in-memory',
  qoder: 'private-file',
  opencode: 'private-file',
  pi: 'env',
  rotom: 'env'
}

export const ORCHESTRATION_SERVER_NAME = MCP_SERVER_NAME

export interface OrchestrationInjection {
  tier: InjectionTier
  sessionTools?: boolean
  serverName: typeof ORCHESTRATION_SERVER_NAME
  url: string
  /** Handed to the Provider once; never placed on argv or in a log. */
  credential: string
  /** The Provider session key the credential registry filed this under; live across adoption. */
  releaseKey(): string
  /** One server entry for a Provider's own config shape (Codex `mcp_servers.<name>`, ACP `mcpServers.<name>`). */
  serverConfig(): Record<string, unknown>
  /** Env entries for the env tier. */
  env(): Record<string, string>
  /** Extra CLI args for the private-file tier; the value is a path, not a secret. */
  extraArgs(): Record<string, string>
  /** Fragment the OpenCode adapter merges into its own 0600 config file. */
  configFragment(): Record<string, unknown>
  /** Register a session-owned resource (e.g. a 0600 config file) to clean up on revoke. */
  onDispose?(cleanup: () => void | Promise<void>): void
  dispose(): Promise<void>
}

export interface PrepareOrchestrationInjectionInput {
  providerId: ProviderId
  sessionTools?: boolean
  providerSessionKey: string
  url: string
  credential: string
  /** Revokes this Provider session's credentials in the daemon registry. */
  revoke(): number
  /** Live key a Provider-session release uses to find the held entry; defaults to `providerSessionKey`. */
  releaseKey?: () => string
  /** Override for tests; production writes into the OS temp directory. */
  privateRoot?: string
}

function serverEntry(url: string, credential: string): Record<string, unknown> {
  return { type: 'http', url, headers: { Authorization: `Bearer ${credential}` } }
}

export async function prepareOrchestrationInjection(
  input: PrepareOrchestrationInjectionInput
): Promise<OrchestrationInjection> {
  if (typeof input.url !== 'string' || !input.url.startsWith('http://127.0.0.1:')) {
    throw new Error('Orchestration injection needs the loopback endpoint URL')
  }
  if (typeof input.credential !== 'string' || input.credential === '') {
    throw new Error('Orchestration injection needs a session credential')
  }
  const tier = INJECTION_TIER[input.providerId]
  const entry = serverEntry(input.url, input.credential)
  let disposed = false
  const cleanups: Array<() => void | Promise<void>> = []
  return {
    tier,
    ...(input.sessionTools ? { sessionTools: true } : {}),
    serverName: ORCHESTRATION_SERVER_NAME,
    url: input.url,
    credential: input.credential,
    serverConfig: () => ({
      [ORCHESTRATION_SERVER_NAME]: {
        url: input.url,
        http_headers: { Authorization: `Bearer ${input.credential}` },
        enabled: true,
        startup_timeout_sec: 10,
        tool_timeout_sec: 35
      }
    }),
    env: () => ({
      SCRY_MCP_URL: input.url,
      SCRY_MCP_TOKEN: input.credential,
      SCRY_MCP_GROUP: ORCHESTRATION_SERVER_NAME
    }),
    extraArgs: () => ({}),
    configFragment: () => ({ mcp: { [ORCHESTRATION_SERVER_NAME]: entry } }),
    releaseKey: input.releaseKey ?? (() => input.providerSessionKey),
    onDispose(cleanup) {
      if (disposed) {
        void Promise.resolve().then(cleanup).catch(() => {})
        return
      }
      cleanups.push(cleanup)
    },
    async dispose() {
      if (disposed) return
      disposed = true
      input.revoke()
      await Promise.allSettled(cleanups.splice(0).map((cleanup) => Promise.resolve().then(cleanup)))
    }
  }
}

/** The env entries a Provider launch must carry, never on argv. */
export function orchestrationEnvFor(
  injection: OrchestrationInjection | undefined
): Record<string, string> {
  return injection?.tier === 'env' ? injection.env() : {}
}

/**
 * The 0600 config path for a Provider that only accepts a file. Undefined when the
 * injection is absent (base endpoint unavailable) or uses another tier, so the
 * Provider starts exactly as it would without the tools.
 */
export function orchestrationConfigArg(
  injection: OrchestrationInjection | undefined
): Record<string, string> {
  return injection?.tier === 'private-file' ? injection.extraArgs() : {}
}
