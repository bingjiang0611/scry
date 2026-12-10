// W31 P6-0 probe: a loopback MCP server that records exactly what a Provider sends.
// Usage: node w31-mcp-probe-server.mjs <logPath> <token> <portFilePath>
import { createServer } from 'node:http'
import { appendFileSync, writeFileSync } from 'node:fs'

const [logPath, token, portFile] = process.argv.slice(2)
if (!logPath || !token || !portFile) {
  console.error('usage: w31-mcp-probe-server.mjs <logPath> <token> <portFilePath>')
  process.exit(2)
}

const tool = {
  name: 'scry_session_list',
  description: 'Probe tool. Lists sessions.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} }
}

function log(entry) {
  appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

const server = createServer({ maxHeaderSize: 8192 }, async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const body = Buffer.concat(chunks).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = undefined
  }
  const authorization = request.headers.authorization ?? ''
  const authorized = authorization === `Bearer ${token}`
  log({
    method: request.method,
    url: request.url,
    host: request.headers.host,
    authorized,
    origin: request.headers.origin,
    hasSessionId: typeof request.headers['mcp-session-id'] === 'string',
    rpcMethod: parsed?.method,
    rpcToolName: parsed?.params?.name
  })
  if (!authorized) {
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, error: { code: -32001, message: 'unauthorized' } }))
    return
  }
  if (parsed?.method === undefined) {
    response.writeHead(400).end()
    return
  }
  if (parsed.id === undefined) {
    response.writeHead(202).end()
    return
  }
  let result
  switch (parsed.method) {
    case 'initialize':
      result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'scry_w31_probe', version: '1' } }
      break
    case 'ping':
      result = {}
      break
    case 'tools/list':
      result = { tools: [tool] }
      break
    case 'tools/call':
      result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, from: 'w31-probe' }) }] }
      break
    default:
      result = undefined
  }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }))
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  writeFileSync(portFile, String(address.port))
})
