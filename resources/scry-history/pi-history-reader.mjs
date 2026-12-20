import { Agent, request } from 'node:http'
import { json } from 'node:stream/consumers'

// App-owned extension. The launch authority is ephemeral and never comes from
// a repository configuration or a tool argument.
export default async function (pi) {
  // W32-B: the base endpoint's session credential arrives as SCRY_MCP_*; the per-run
  // reader stays the fallback for a run without a session injection. Every launch
  // variable is removed before any child process can inherit this environment.
  const session = process.env.SCRY_MCP_URL !== undefined || process.env.SCRY_MCP_TOKEN !== undefined
  const url = session ? process.env.SCRY_MCP_URL : process.env.SCRY_HISTORY_READER_URL
  const token = session ? process.env.SCRY_MCP_TOKEN : process.env.SCRY_HISTORY_READER_TOKEN
  const snapshotId = process.env.SCRY_HISTORY_READER_SNAPSHOT
  delete process.env.SCRY_MCP_URL
  delete process.env.SCRY_MCP_TOKEN
  delete process.env.SCRY_HISTORY_READER_URL
  delete process.env.SCRY_HISTORY_READER_TOKEN
  delete process.env.SCRY_HISTORY_READER_SNAPSHOT
  if (!url || !token || !snapshotId) throw new Error('Scry history reader launch authority is missing')
  const endpoint = new URL(url)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.pathname !== '/mcp' || endpoint.username || endpoint.password) {
    throw new Error('Scry history reader endpoint is not local')
  }
  // Node's global fetch can proxy even loopback requests. Keep this capability
  // on a direct socket without changing the provider's own proxy environment.
  const agent = new Agent({ proxyEnv: {} })
  let sequence = 0
  async function call(method, params, signal) {
    const timeout = AbortSignal.timeout(35000)
    const response = await new Promise((resolve, reject) => {
      const outgoing = request(endpoint, {
        method: 'POST', agent,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }, resolve)
      outgoing.once('error', reject)
      outgoing.end(JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }))
    })
    if (response.statusCode !== 200) {
      response.resume()
      throw new Error(`Scry history reader rejected the request (${response.statusCode})`)
    }
    const body = await json(response)
    if (body.error) throw new Error(body.error.message)
    return body.result
  }
  const history = 'scry_thread_read'
  const { tools } = await call('tools/list')
  const registered = new Set()
  for (const { name, description, inputSchema } of tools) {
    if (!/^scry_[a-z_]+$/.test(name) || (!session && name !== history)) continue
    pi.registerTool({
      name, label: name === history ? 'Conversation history' : name,
      description, parameters: inputSchema,
      async execute(_id, args, signal) {
        const result = await call('tools/call', { name, arguments: args }, signal)
        if (result.isError) throw new Error(result.content[0]?.text ?? 'Scry tool failed')
        return { content: result.content, details: name === history ? { snapshotId } : {} }
      }
    })
    registered.add(name)
  }
  const verifyReady = async (_event, context) => {
    const result = await call('tools/list')
    const available = new Set(result.tools.map(tool => tool.name))
    const loaded = new Set(pi.getAllTools().map(tool => tool.name))
    const active = new Set(pi.getActiveTools())
    if (!registered.has(history) || [...registered].some(name => !available.has(name) || !loaded.has(name) || !active.has(name))) {
      throw new Error('Scry history reader is not active')
    }
    // RPC notify is a supported startup event; stdout is not a control channel.
    context.ui.notify(`scry_history_ready:${snapshotId}`, 'info')
  }
  // A later model_select handler can change active tools. An owned command runs
  // after that lifecycle, without creating a user message or calling a model.
  pi.registerCommand(`scry_history_ready_${snapshotId.replaceAll('-', '')}`, {
    description: 'Check this run’s Scry history tool before user input',
    handler: verifyReady
  })
}
