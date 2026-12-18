import type { OpencodeClient } from '@opencode-ai/sdk/v2'
import { record } from './opencode-records'

type FetchLike = typeof globalThis.fetch

export interface OpenCodeV2ClientOptions {
  baseUrl: string
  directory: string
  headers: Record<string, string>
  fetch: FetchLike
}

interface RequestOptions {
  query?: Record<string, string | undefined>
  body?: unknown
  signal?: AbortSignal
}

interface SseEvent {
  type?: unknown
  data?: unknown
  [key: string]: unknown
}

function permissionRuleset(permission: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(permission)) return undefined
  return permission.map((raw) => {
    const rule = record(raw)
    return {
      action: String(rule.permission ?? rule.action ?? '*'),
      resource: String(rule.pattern ?? rule.resource ?? '*'),
      effect: rule.effect ?? rule.action
    }
  })
}

function modelRef(model: unknown, variant?: unknown): Record<string, unknown> | undefined {
  const value = record(model)
  const id = typeof value.modelID === 'string' ? value.modelID : typeof value.id === 'string' ? value.id : undefined
  const providerID = typeof value.providerID === 'string' ? value.providerID : undefined
  if (!id || !providerID) return undefined
  const selectedVariant = typeof variant === 'string' && variant
    ? variant
    : typeof value.variant === 'string' && value.variant
      ? value.variant
      : undefined
  return {
    id,
    providerID,
    ...(selectedVariant ? { variant: selectedVariant } : {})
  }
}

function parseSseJson(payload: string): SseEvent | undefined {
  try {
    const parsed = JSON.parse(payload)
    return parsed && typeof parsed === 'object' ? parsed as SseEvent : undefined
  } catch {
    return undefined
  }
}

async function* readSse(response: Response, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  let aborted = false
  let abortResolve: (() => void) | undefined
  const abortPromise = new Promise<'aborted'>((resolve) => {
    abortResolve = () => resolve('aborted')
  })
  const onAbort = (): void => {
    aborted = true
    abortResolve?.()
    void reader.cancel().catch(() => undefined)
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    while (true) {
      if (aborted) throw new DOMException('Aborted', 'AbortError')
      const read = await Promise.race([reader.read(), abortPromise])
      if (read === 'aborted' || aborted) throw new DOMException('Aborted', 'AbortError')
      const { done, value } = read
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      while (true) {
        const separator = /\r?\n\r?\n/.exec(buffer)
        if (!separator || separator.index === undefined) break
        const chunk = buffer.slice(0, separator.index)
        buffer = buffer.slice(separator.index + separator[0].length)
        const data = chunk
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
        if (!data) continue
        const event = parseSseJson(data)
        if (event) yield event
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort)
    if (aborted) await reader.cancel().catch(() => undefined)
    try {
      reader.releaseLock()
    } catch {
      // The reader may already be detached after cancellation.
    }
  }
}

interface NormalizedMessage {
  info: Record<string, unknown>
  parts: unknown[]
}

function contentParts(raw: Record<string, unknown>, messageID: string): unknown[] {
  const content = Array.isArray(raw.content) ? raw.content : []
  const parts: unknown[] = []
  for (const itemRaw of content) {
    const item = record(itemRaw)
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text, messageID })
    } else if (item.type === 'reasoning' && typeof item.text === 'string') {
      parts.push({ type: 'reasoning', text: item.text, messageID })
    } else if (item.type === 'tool') {
      const state = record(item.state)
      const input = record(state.input)
      const output = state.status === 'completed'
        ? JSON.stringify(state.content ?? null)
        : state.status === 'error'
          ? JSON.stringify(state.error ?? state.content ?? null)
          : undefined
      parts.push({
        type: 'tool',
        callID: item.id,
        tool: item.name,
        messageID,
        state: {
          status: state.status,
          input,
          ...(output === undefined ? {} : { output })
        }
      })
    }
  }
  return parts
}

function normalizeMessages(records: unknown[]): NormalizedMessage[] {
  const ordered = records
    .map((raw, index) => {
      const message = record(raw)
      const created = record(message.time).created
      return { raw: message, index, created: typeof created === 'number' ? created : index }
    })
    .sort((left, right) => left.created - right.created || left.index - right.index)
  const normalized: Array<{ index: number; row: NormalizedMessage }> = []
  let currentUserID: string | undefined
  for (const { raw, index } of ordered) {
    const type = String(raw.type ?? '')
    if (type === 'user') {
      const id = String(raw.id ?? '')
      if (!id) continue
      currentUserID = id
      const info = { ...raw, id, role: 'user', type: 'user' }
      const parts: unknown[] = [{ type: 'text', text: String(raw.text ?? ''), messageID: id }]
      const files = Array.isArray(raw.files) ? raw.files.map(record) : []
      for (const file of files) {
        const mime = String(file.mime ?? 'application/octet-stream')
        const data = String(file.data ?? '')
        parts.push({
          type: 'file',
          mime,
          ...(typeof file.name === 'string' ? { filename: file.name } : {}),
          url: `data:${mime};base64,${data}`,
          messageID: id
        })
      }
      normalized.push({ index, row: { info, parts } })
    } else if (type === 'assistant') {
      const id = String(raw.id ?? '')
      if (!id) continue
      const model = record(raw.model)
      const info = {
        ...raw,
        id,
        role: 'assistant',
        type: 'assistant',
        ...(currentUserID ? { parentID: currentUserID } : {}),
        modelID: typeof model.id === 'string' ? model.id : raw.modelID,
        providerID: typeof model.providerID === 'string' ? model.providerID : raw.providerID,
        ...(raw.finish === undefined && raw.rawFinish !== undefined ? { finish: raw.rawFinish } : {})
      }
      normalized.push({ index, row: { info, parts: contentParts(raw, id) } })
    }
  }
  return normalized.sort((left, right) => left.index - right.index).map(({ row }) => row)
}

function rawAssistantInfo(raw: Record<string, unknown>, parentID: string | undefined): Record<string, unknown> {
  const model = record(raw.model)
  return {
    ...raw,
    role: 'assistant',
    type: 'assistant',
    ...(parentID ? { parentID } : {}),
    modelID: typeof model.id === 'string' ? model.id : raw.modelID,
    providerID: typeof model.providerID === 'string' ? model.providerID : raw.providerID
  }
}

export function createOpenCodeV2Client(options: OpenCodeV2ClientOptions): OpencodeClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const directory = options.directory
  const fetchImpl = options.fetch
  const headers = { ...options.headers }
  const toolNames = new Map<string, string>()
  const formFields = new Map<string, { keys: string[]; multi: boolean[] }>()

  const locationQuery = (pathDirectory = directory): Record<string, string | undefined> => ({
    'location[directory]': pathDirectory
  })

  async function request(method: string, path: string, requestOptions: RequestOptions = {}): Promise<Record<string, unknown>> {
    const url = new URL(path, `${baseUrl}/`)
    for (const [key, value] of Object.entries(requestOptions.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value)
    }
    const requestHeaders: Record<string, string> = {
      ...headers,
      ...(requestOptions.body === undefined ? {} : { 'Content-Type': 'application/json' })
    }
    const init: RequestInit = {
      method,
      headers: requestHeaders,
      ...(requestOptions.body === undefined ? {} : { body: JSON.stringify(requestOptions.body) }),
      ...(requestOptions.signal ? { signal: requestOptions.signal } : {})
    }
    const req = new Request(url, init)
    let response: Response
    try {
      response = await fetchImpl(req)
    } catch (error) {
      return { error, request: req }
    }
    const text = await response.text().catch(() => '')
    let body: unknown
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = { message: text }
      }
    }
    if (!response.ok) return { error: body ?? { message: response.statusText }, request: req, response }
    return { data: body ?? true }
  }

  async function connectEvents(signal?: AbortSignal): Promise<{ stream: AsyncGenerator<SseEvent>; close: () => void }> {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    const req = new Request(`${baseUrl}/api/event`, {
      method: 'GET',
      headers: { ...headers, Accept: 'text/event-stream' },
      signal: controller.signal
    })
    const response = await fetchImpl(req)
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`OpenCode v2 event stream failed: HTTP ${response.status}${text ? ` ${text.slice(0, 200)}` : ''}`)
    }
    const raw = readSse(response, controller.signal)
    const close = (): void => {
      controller.abort()
      if (signal) signal.removeEventListener('abort', abort)
    }
    return { stream: raw, close }
  }

  async function fetchMessages(sessionID: string, limit: number, signal?: AbortSignal): Promise<NormalizedMessage[]> {
    const collected: unknown[] = []
    let cursor: string | undefined
    let first = true
    while (collected.length < limit) {
      const query: Record<string, string | undefined> = {
        limit: String(Math.min(200, limit - collected.length)),
        ...(first ? { order: 'asc' } : { ...(cursor ? { cursor } : {}) })
      }
      const result = await request('GET', `/api/session/${encodeURIComponent(sessionID)}/message`, { query, signal })
      if (result.error !== undefined) {
        throw new Error(String(record(record(result.error).data).message ?? record(result.error).message ?? JSON.stringify(result.error)))
      }
      const page = record(result.data)
      const data = Array.isArray(page.data) ? page.data : []
      collected.push(...data)
      const next = record(page.cursor).next
      cursor = typeof next === 'string' && next ? next : undefined
      first = false
      if (!cursor || data.length === 0) break
    }
    return normalizeMessages(collected.slice(0, limit))
  }

  async function switchModel(sessionID: string, model: unknown, variant?: unknown, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    const ref = modelRef(model, variant)
    if (!ref) return undefined
    const result = await request('POST', `/api/session/${encodeURIComponent(sessionID)}/model`, {
      body: { model: ref },
      signal
    })
    return result.error !== undefined ? result : undefined
  }

  async function collectTurn(
    sessionID: string,
    inboxID: string | undefined,
    startedAt: number,
    stream: AsyncGenerator<SseEvent>,
    signal?: AbortSignal
  ): Promise<{ info: Record<string, unknown>; parts: unknown[] }> {
    let sawOwn = false
    let assistantID: string | undefined
    let stepFinish: string | undefined
    let executionError: unknown
    let outcome: 'succeeded' | 'failed' | 'interrupted' | undefined
    for await (const event of stream) {
      const type = String(event.type ?? '')
      const data = record(event.data)
      if (data.sessionID !== sessionID) continue
      if (type === 'session.inbox.enqueued' || type === 'session.inbox.delivered') {
        if (inboxID && (data.inboxID === inboxID || record(data.item).id === inboxID)) sawOwn = true
      }
      if (type === 'session.step.started' || type === 'session.step.ended' || type === 'session.step.failed') {
        if (typeof data.assistantMessageID === 'string' && data.assistantMessageID) {
          assistantID = data.assistantMessageID
          sawOwn = true
        }
        if (type === 'session.step.ended' && typeof data.finish === 'string') stepFinish = data.finish
        if (type === 'session.step.failed' && data.error !== undefined) executionError = data.error
      }
      if (type === 'session.execution.started') sawOwn = true
      if (type === 'session.execution.interrupted' || type === 'session.execution.failed' || type === 'session.execution.succeeded') {
        if (!sawOwn) continue
        if (type === 'session.execution.interrupted') outcome = 'interrupted'
        if (type === 'session.execution.failed') {
          outcome = 'failed'
          executionError ??= data.error
        }
        if (type === 'session.execution.succeeded') outcome = 'succeeded'
        break
      }
    }
    if (signal?.aborted) throw new Error('OpenCode 请求已取消')
    outcome ??= 'failed'
    let rows: NormalizedMessage[] = []
    try {
      rows = await fetchMessages(sessionID, 1_000)
    } catch {
      rows = []
    }
    let chosen = assistantID
      ? rows.find((row) => row.info.id === assistantID)
      : [...rows].reverse().find((row) => row.info.role === 'assistant' && typeof record(row.info.time).created === 'number' && Number(record(row.info.time).created) >= startedAt - 1000)
    if (!chosen) {
      const fallbackRaw: Record<string, unknown> = {
        id: assistantID ?? `${sessionID}:turn`,
        time: { created: startedAt, completed: Date.now() },
        content: []
      }
      chosen = { info: rawAssistantInfo(fallbackRaw, inboxID), parts: [] }
    }
    const raw = chosen.info
    const info: Record<string, unknown> = {
      ...raw,
      role: 'assistant',
      type: 'assistant',
      ...(inboxID ? { parentID: inboxID } : {}),
      time: {
        ...record(raw.time),
        completed: typeof record(raw.time).completed === 'number' ? record(raw.time).completed : Date.now()
      },
      finish: outcome === 'interrupted'
        ? 'aborted'
        : outcome === 'failed' || infoHasError(raw) || executionError
          ? 'error'
          : stepFinish ?? (typeof raw.finish === 'string' ? raw.finish : 'stop')
    }
    if (outcome === 'failed' && info.error === undefined) {
      info.error = executionError ?? { message: 'OpenCode execution failed' }
    }
    return { info, parts: chosen.parts }
  }

  function infoHasError(info: Record<string, unknown>): boolean {
    return info.error !== undefined && info.error !== null
  }

  function normalizeEvent(raw: SseEvent): SseEvent {
    const type = String(raw.type ?? '')
    const data = record(raw.data)
    if (type === 'permission.asked') {
      return { ...raw, type: 'permission.v2.asked', properties: data }
    }
    if (type === 'form.created') {
      const form = record(data.form)
      const fields = Array.isArray(form.fields) ? form.fields.map(record) : []
      const keys = fields.map((field) => String(field.key ?? ''))
      formFields.set(String(form.id ?? ''), {
        keys,
        multi: fields.map((field) => field.type === 'multiselect')
      })
      return {
        ...raw,
        type: 'question.v2.asked',
        properties: {
          id: form.id,
          sessionID: form.sessionID,
          questions: fields.map((field) => ({
            header: field.title ?? '',
            question: field.title ?? '',
            options: (Array.isArray(field.options) ? field.options : []).map(record).map((option) => ({
              label: String(option.label ?? option.value ?? ''),
              description: String(option.description ?? '')
            })),
            multiple: field.type === 'multiselect'
          })),
          tool: { callID: form.id }
        }
      }
    }
    if (type === 'session.tool.input.started') {
      if (typeof data.id === 'string' && typeof data.name === 'string') toolNames.set(data.id, data.name)
      return raw
    }
    if (type === 'session.tool.called' || type === 'session.tool.success' || type === 'session.tool.failed') {
      const tool = typeof data.id === 'string' ? toolNames.get(data.id) ?? '' : ''
      return {
        ...raw,
        type: type.replace('session.tool.', 'session.next.tool.'),
        properties: {
          ...data,
          callID: data.id,
          tool,
          timestamp: raw.created,
          ...(type === 'session.tool.success' ? { result: data.content } : {}),
          ...(type === 'session.tool.failed' ? { result: data.error ?? data.content } : {})
        }
      }
    }
    if (type === 'session.text.delta') {
      return { ...raw, type: 'session.next.text.delta', properties: data }
    }
    if (type === 'session.reasoning.delta') {
      return { ...raw, type: 'session.next.reasoning.delta', properties: data }
    }
    if (type === 'session.compaction.ended') {
      return {
        ...raw,
        type: 'session.next.compaction.ended',
        properties: { ...data, messageID: raw.id, timestamp: raw.created }
      }
    }
    return raw
  }

  const client = {
    session: {
      async create(params: Record<string, unknown>) {
        const ruleset = permissionRuleset(params.permission)
        const model = modelRef(params.model)
        const body: Record<string, unknown> = {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.directory ? { location: { directory: params.directory } } : {}),
          ...(model ? { model } : {}),
          ...(ruleset ? { permissions: ruleset } : {})
        }
        const result = await request('POST', '/api/session', { body })
        if (result.error !== undefined) return result
        const data = record(result.data).data
        return { data: data ?? result.data }
      },
      async update(params: Record<string, unknown>) {
        const ruleset = permissionRuleset(params.permission)
        return request('PATCH', `/api/session/${encodeURIComponent(String(params.sessionID))}`, {
          body: {
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(ruleset ? { permissions: ruleset } : {})
          }
        })
      },
      async abort(params: Record<string, unknown>) {
        const result = await request('POST', `/api/session/${encodeURIComponent(String(params.sessionID))}/interrupt`)
        if (result.error !== undefined) return result
        return { data: true }
      },
      async prompt(params: Record<string, unknown>, options?: { signal?: AbortSignal }) {
        const sessionID = String(params.sessionID)
        const signal = options?.signal
        const startedAt = Date.now()
        const sse = await connectEvents(signal)
        try {
          if (params.model) {
            const switched = await switchModel(sessionID, params.model, params.variant, signal)
            if (switched?.error !== undefined) return switched
          }
          const text = Array.isArray(params.parts)
            ? params.parts.map(record).filter((part) => part.type === 'text').map((part) => String(part.text ?? '')).join('')
            : ''
          const files = Array.isArray(params.parts)
            ? params.parts.map(record).filter((part) => part.type === 'file').map((part) => {
                const url = String(part.url ?? '')
                const match = /^data:([^;]+);base64,(.*)$/.exec(url)
                const mime = String(part.mime ?? match?.[1] ?? 'application/octet-stream')
                const data = match?.[2] ?? ''
                return {
                  uri: url || `data:${mime};base64,${data}`,
                  ...(typeof part.filename === 'string' ? { name: part.filename } : {})
                }
              })
            : []
          const promptResult = await request('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
            body: {
              text,
              ...(files.length > 0 ? { files } : {})
            },
            signal
          })
          if (promptResult.error !== undefined) return promptResult
          const inboxID = String(record(record(promptResult.data).data).id ?? '')
          const done = await collectTurn(sessionID, inboxID || undefined, startedAt, sse.stream, signal)
          return { data: done }
        } finally {
          sse.close()
        }
      },
      async command(params: Record<string, unknown>, options?: { signal?: AbortSignal }) {
        const sessionID = String(params.sessionID)
        const signal = options?.signal
        const startedAt = Date.now()
        const sse = await connectEvents(signal)
        try {
          if (typeof params.model === 'string') {
            const slash = params.model.indexOf('/')
            if (slash > 0) {
              const switched = await switchModel(sessionID, {
                providerID: params.model.slice(0, slash),
                id: params.model.slice(slash + 1)
              }, params.variant, signal)
              if (switched?.error !== undefined) return switched
            }
          }
          const result = await request('POST', `/api/session/${encodeURIComponent(sessionID)}/command`, {
            body: {
              name: String(params.command ?? ''),
              text: String(params.arguments ?? ''),
              ...(Array.isArray(params.files) && params.files.length > 0 ? { files: params.files } : {})
            },
            signal
          })
          if (result.error !== undefined) return result
          const inboxID = String(record(record(result.data).data).id ?? record(result.data).id ?? '')
          const done = await collectTurn(sessionID, inboxID || undefined, startedAt, sse.stream, signal)
          return { data: done }
        } finally {
          sse.close()
        }
      },
      async messages(params: Record<string, unknown>) {
        try {
          const rows = await fetchMessages(String(params.sessionID), Number(params.limit ?? 100), params.signal as AbortSignal | undefined)
          return { data: rows }
        } catch (error) {
          return { error }
        }
      },
      async message(params: Record<string, unknown>) {
        try {
          const rows = await fetchMessages(String(params.sessionID), 1_000)
          const found = rows.find((row) => row.info.id === params.messageID)
          return { data: found }
        } catch (error) {
          return { error }
        }
      },
      async fork(params: Record<string, unknown>) {
        const sessionID = String(params.sessionID)
        try {
          const rows = await fetchMessages(sessionID, 1_000)
          const index = rows.findIndex((row) => row.info.id === params.messageID)
          if (index < 0) throw new Error('OpenCode 会话无法定位 fork 边界消息')
          const before = index + 1 < rows.length ? rows[index + 1]!.info.id : null
          const result = await request('POST', `/api/session/${encodeURIComponent(sessionID)}/fork`, {
            body: { before }
          })
          if (result.error !== undefined) return result
          const data = record(result.data).data
          return { data: data ?? result.data }
        } catch (error) {
          return { error }
        }
      }
    },
    event: {
      async subscribe(_params: Record<string, unknown>, eventOptions?: { signal?: AbortSignal }) {
        const sse = await connectEvents(eventOptions?.signal)
        async function* stream(): AsyncGenerator<unknown> {
          try {
            for await (const raw of sse.stream) {
              yield normalizeEvent(raw)
            }
          } finally {
            sse.close()
          }
        }
        return { stream: stream() }
      }
    },
    permission: {
      async reply() {
        return { error: { message: 'OpenCode v2 权限回复需要 sessionID，已由版本化事件路径处理' } }
      }
    },
    question: {
      async reply() {
        return { error: { message: 'OpenCode v2 表单回复需要 sessionID，已由版本化事件路径处理' } }
      },
      async reject() {
        return { error: { message: 'OpenCode v2 表单拒绝需要 sessionID，已由版本化事件路径处理' } }
      }
    },
    v2: {
      model: {
        async list(params: Record<string, unknown>) {
          const location = record(params.location)
          const dir = typeof location.directory === 'string' ? location.directory : directory
          const result = await request('GET', '/api/model', { query: locationQuery(dir) })
          if (result.error !== undefined) return result
          const body = record(result.data)
          const models = Array.isArray(body.data) ? body.data.map((raw) => {
            const model = record(raw)
            return {
              ...model,
              id: typeof model.modelID === 'string' && model.modelID ? model.modelID : model.id
            }
          }) : []
          return { data: { ...body, data: models } }
        }
      },
      skill: {
        async list(params: Record<string, unknown>) {
          const location = record(params.location)
          const dir = typeof location.directory === 'string' ? location.directory : directory
          const result = await request('GET', '/api/skill', { query: locationQuery(dir) })
          if (result.error !== undefined) return result
          const body = record(result.data)
          const skills = Array.isArray(body.data) ? body.data.map((raw) => {
            const skill = record(raw)
            return {
              ...skill,
              location: typeof skill.location === 'string' ? skill.location : String(skill.path ?? '')
            }
          }) : []
          return { data: { ...body, data: skills } }
        }
      },
      command: {
        async list(params: Record<string, unknown>) {
          const location = record(params.location)
          const dir = typeof location.directory === 'string' ? location.directory : directory
          return request('GET', '/api/command', { query: locationQuery(dir) })
        }
      },
      session: {
        permission: {
          async reply(params: Record<string, unknown>) {
            return request(
              'POST',
              `/api/session/${encodeURIComponent(String(params.sessionID))}/permission/${encodeURIComponent(String(params.requestID))}/reply`,
              { body: { decision: String(params.reply ?? 'reject') } }
            )
          }
        },
        question: {
          async reply(params: Record<string, unknown>) {
            const formID = String(params.requestID)
            const fields = formFields.get(formID)
            const reply = record(params.questionV2Reply)
            const answers = Array.isArray(reply.answers) ? reply.answers : []
            const answer: Record<string, unknown> = {}
            if (fields) {
              fields.keys.forEach((key, index) => {
                const given = answers[index]
                answer[key] = fields.multi[index] ? (Array.isArray(given) ? given : []) : (Array.isArray(given) ? given[0] ?? '' : given ?? '')
              })
            }
            return request(
              'POST',
              `/api/session/${encodeURIComponent(String(params.sessionID))}/form/${encodeURIComponent(formID)}/reply`,
              { body: { answer } }
            )
          },
          async reject(params: Record<string, unknown>) {
            return request(
              'DELETE',
              `/api/session/${encodeURIComponent(String(params.sessionID))}/form/${encodeURIComponent(String(params.requestID))}`
            )
          }
        }
      }
    },
    mcp: {
      async status(params: Record<string, unknown>) {
        const result = await request('GET', '/api/mcp', {
          query: locationQuery(typeof params.directory === 'string' ? params.directory : directory)
        })
        if (result.error !== undefined) return result
        const list = Array.isArray(record(result.data).data) ? record(result.data).data as unknown[] : []
        const statuses: Record<string, unknown> = {}
        for (const itemRaw of list) {
          const item = record(itemRaw)
          const name = String(item.name ?? '')
          const status = record(item.status)
          if (!name) continue
          statuses[name] = {
            status: status.status === 'needs_auth' ? 'needs_auth' : status.status,
            ...(typeof status.error === 'string' ? { error: status.error } : {})
          }
        }
        return { data: statuses }
      },
      async connect(params: Record<string, unknown>) {
        return request('POST', `/api/experimental/mcp/${encodeURIComponent(String(params.name))}/connect`, {
          query: locationQuery(typeof params.directory === 'string' ? params.directory : directory)
        })
      },
      async disconnect(params: Record<string, unknown>) {
        return request('POST', `/api/experimental/mcp/${encodeURIComponent(String(params.name))}/disconnect`, {
          query: locationQuery(typeof params.directory === 'string' ? params.directory : directory)
        })
      },
      auth: {
        async authenticate() {
          return { error: { message: 'OpenCode v2 的 MCP OAuth 认证尚未适配' } }
        }
      }
    },
    normalizeEvent

  }
  return client as unknown as OpencodeClient
}
