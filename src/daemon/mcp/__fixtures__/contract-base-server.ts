import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { ProviderId } from '../../../shared/provider'
import type { AgentCallerIdentity, ToolGroupId } from '../../../shared/session-messaging'
import { toolGroupsFor, type ToolGroup } from '../tool-group'

/**
 * Contract stub for the daemon MCP base (plan §3.4) until B's `base-server.ts` lands.
 *
 * It carries exactly the wiring C depends on — endpoint, bearer authentication, group filtering by
 * the granted groups and the provider, JSON-RPC dispatch into `ToolGroup.handle` — and nothing else:
 * no credentials registry, no provisioning, no injection. Tests drive the real HTTP entry through
 * this stub now; the same tests then run against B's base once it is on main.
 */
export interface ContractBaseServerOptions {
  groups: readonly ToolGroup[]
  granted: readonly ToolGroupId[]
  caller: AgentCallerIdentity
  providerId: ProviderId
  credential: string
  commitSeq?: () => number
}

export interface ContractBaseServer {
  url: string
  close(): Promise<void>
}

const MAX_BODY = 32 * 1024

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_BODY) throw new Error('request exceeds 32 KiB')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

export async function startContractBaseServer(options: ContractBaseServerOptions): Promise<ContractBaseServer> {
  const granted = new Set(options.granted)
  const usable = toolGroupsFor({ granted: [...granted], providerId: options.providerId })
  let host = ''

  const server = createServer({ requestTimeout: 35_000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/mcp') {
      response.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    if (request.headers.host !== host || request.headers.origin) {
      response.writeHead(403).end()
      return
    }
    if (request.headers.authorization !== `Bearer ${options.credential}`) {
      response.writeHead(401).end()
      return
    }
    let id: string | number | null = null
    try {
      const body = JSON.parse(await readBody(request)) as Record<string, unknown>
      if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') throw new Error('invalid JSON-RPC request')
      if (body.id === undefined) {
        response.writeHead(202).end()
        return
      }
      id = body.id as string | number
      const params = (body.params ?? {}) as Record<string, unknown>
      switch (body.method) {
        case 'initialize':
          reply(response, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'scry_mcp', version: '1' }
            }
          })
          return
        case 'ping':
          reply(response, 200, { jsonrpc: '2.0', id, result: {} })
          return
        case 'tools/list':
          reply(response, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              tools: usable.flatMap((group) => group.tools.map((tool) => ({ ...tool, _meta: { group: group.id } })))
            }
          })
          return
        case 'tools/call': {
          const name = params.name
          const group = usable.find((candidate) => candidate.tools.some((tool) => tool.name === name))
          if (typeof name !== 'string' || !group) {
            reply(response, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool' } })
            return
          }
          const result = await group.handle({
            caller: options.caller,
            group: group.id,
            tool: name,
            providerId: options.providerId,
            args: params.arguments ?? {},
            seq: options.commitSeq?.() ?? 0
          })
          reply(response, 200, { jsonrpc: '2.0', id, result })
          return
        }
        default:
          reply(response, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported method' } })
      }
    } catch (error) {
      reply(response, 400, {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: error instanceof Error ? error.message : 'request failed' }
      })
    }
  })
  server.maxConnections = 8
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('contract base server did not bind a port')
  host = `127.0.0.1:${address.port}`
  return {
    url: `http://${host}/mcp`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections()
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}
