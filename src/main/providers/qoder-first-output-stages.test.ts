import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureRunStageTiming } from '../run-stage-timing'
import { prepareOrchestrationInjection } from './orchestration-injection'

const sdk = vi.hoisted(() => ({ query: vi.fn(), getSessionMessages: vi.fn(), spawn: vi.fn() }))
const diagnostics = vi.hoisted(() => ({ capture: vi.fn(), signal: vi.fn() }))

vi.mock('node:child_process', () => ({ spawn: sdk.spawn }))
vi.mock('@qoder-ai/qoder-agent-sdk', () => ({
  qodercliAuth: () => ({ type: 'qodercli' }),
  query: sdk.query,
  getSessionMessages: sdk.getSessionMessages,
  forkSession: vi.fn()
}))
vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => '/bin/qodercli',
  runtimeCliEnv: () => ({}),
  shellEnv: () => ({})
}))
vi.mock('../process-diagnostics', async () => {
  const actual = await vi.importActual<typeof import('../process-diagnostics')>('../process-diagnostics')
  return { ...actual, captureProcessIdentity: diagnostics.capture, signalProcessTreeWithIdentity: diagnostics.signal }
})

const { createQoderAdapter } = await import('./qoder')

const directories: string[] = []
const temp = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'scry-qoder-stages-'))
  directories.push(directory)
  return directory
}

interface Mark { runId: string; stage: string; at: number; pid: number }

const readMarks = (directory: string): Mark[] =>
  readFileSync(join(directory, 'diagnostics', 'run-timing.ndjson'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line) as Mark)

const at = (marks: Mark[], stage: string): number => {
  const mark = marks.find((candidate) => candidate.stage === stage)
  if (!mark) throw new Error(`missing stage ${stage}: ${marks.map((entry) => entry.stage).join(',')}`)
  return mark.at
}

/**
 * W33-D: the Provider-side boundaries between `providerStart` and `firstOutput`. The fake CLI
 * pulls the prompt, reports its init (with MCP statuses) and finishes; the daemon endpoint's own
 * `mcp*` marks live in qoder-mcp-endpoint-stages.test.ts.
 */
describe('Qoder first-output stage marks', () => {
  beforeEach(() => {
    process.env.SCRY_RUN_TIMING = '1'
    vi.clearAllMocks()
    diagnostics.capture.mockReset().mockResolvedValue(undefined)
    sdk.getSessionMessages.mockReset().mockResolvedValue([])
    sdk.spawn.mockReturnValue(Object.assign(new EventEmitter(), { pid: 931, kill: vi.fn() }))
    sdk.query.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        await prompt[Symbol.asyncIterator]().next()
        yield { type: 'system', subtype: 'init', session_id: 'native-stages', mcp_servers: [{ name: 'scry_mcp', status: 'connected' }] }
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }
        yield { type: 'result', subtype: 'success', session_id: 'native-stages' }
      },
      close: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined)
    }))
  })

  afterEach(() => {
    delete process.env.SCRY_RUN_TIMING
    configureRunStageTiming(null)
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  it('records config, spawn, init and sent in order, on one run', async () => {
    const directory = temp()
    configureRunStageTiming(directory)
    // A real spawn callback is what stamps `qoderSpawn`; the fake SDK asks its options for one.
    sdk.query.mockImplementation(({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
      const spawnQoderCLIProcess = options.spawnQoderCLIProcess as (input: Record<string, unknown>) => unknown
      spawnQoderCLIProcess({ command: '/bin/qodercli', args: [], cwd: '/repo', env: {}, signal: new AbortController().signal })
      return {
        async *[Symbol.asyncIterator]() {
          const iterator = prompt[Symbol.asyncIterator]()
          await iterator.next()
          yield { type: 'system', subtype: 'init', session_id: 'native-stages', mcp_servers: [{ name: 'scry_mcp', status: 'connected' }] }
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }
          yield { type: 'result', subtype: 'success', session_id: 'native-stages' }
        },
        close: vi.fn().mockResolvedValue(undefined),
        interrupt: vi.fn().mockResolvedValue(undefined)
      }
    })
    const injection = await prepareOrchestrationInjection({
      providerId: 'qoder',
      providerSessionKey: 'qoder\u0000\u0000/repo\u0000stages',
      url: 'http://127.0.0.1:41234/mcp',
      credential: 'cred-stages',
      revoke: () => 1
    })
    const adapter = createQoderAdapter('/home/test')
    const run = await adapter.run({
      runId: 'run-stages', prompt: 'work', cwd: '/repo', attachments: [], emit: () => {}, orchestration: injection
    } as never).promise
    await injection.dispose()

    expect(run.status).toBe('completed')
    const marks = readMarks(directory)
    expect(marks.every((mark) => mark.runId === 'run-stages' && mark.pid === process.pid)).toBe(true)
    expect(marks.map((mark) => mark.stage)).toEqual([
      'qoderConfigStart', 'qoderConfigWritten', 'qoderSpawn', 'qoderPromptSent', 'qoderInit'
    ])
    // The file write is inside the marked window; spawn follows it; the prompt is only sent
    // after the process exists, and init cannot precede the process it describes.
    expect(at(marks, 'qoderConfigWritten')).toBeGreaterThanOrEqual(at(marks, 'qoderConfigStart'))
    expect(at(marks, 'qoderSpawn')).toBeGreaterThanOrEqual(at(marks, 'qoderConfigWritten'))
    expect(at(marks, 'qoderPromptSent')).toBeGreaterThanOrEqual(at(marks, 'qoderSpawn'))
    expect(at(marks, 'qoderInit')).toBeGreaterThanOrEqual(at(marks, 'qoderSpawn'))
  })

  it('writes nothing when the measurement variable is unset', async () => {
    delete process.env.SCRY_RUN_TIMING
    const directory = temp()
    configureRunStageTiming(directory)
    const adapter = createQoderAdapter('/home/test')
    await adapter.run({ runId: 'run-quiet', prompt: 'work', cwd: '/repo', attachments: [], emit: () => {} } as never).promise
    expect(() => readMarks(directory)).toThrow()
  })
})