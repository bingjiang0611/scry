import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ProviderRegistry } from '../main/providers/registry'
import { listArtifacts, readArtifact } from '../main/artifact-store'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTempDirs()
})

it('publishes workspace artifacts through the managed conversation’s injected MCP endpoint', async () => {
  const spy = vi.spyOn(ProviderRegistry.prototype, 'run')
  const daemon = await startTestDaemon()
  try {
    const created = await daemon.localOp('conversation', 'create', [daemon.workspace])
    expect(created.error).toBeUndefined()
    const conversationId = created.result.id as string
    const preview = await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])
    const sent = await daemon.localOp('conversation', 'send', [{
      providerId: 'codex', conversationId, commandId: randomUUID(), prompt: 'side chat hold artifacts',
      expectedRevision: preview.result.revision, expectedContinuationKey: preview.result.target.continuationKey,
      selectedItems: []
    }])
    expect(sent.error).toBeUndefined()
    const runId = sent.result.runId as string
    const injection = () => spy.mock.calls.find(([, req]) => req.runId === runId)?.[1].orchestration
    await expect.poll(() => Boolean(injection()?.url), { timeout: 20_000 }).toBe(true)
    const { url, credential } = injection()!
    const rpc = async (method: string, params = {}) => {
      const response = await fetch(url!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      expect(response.status).toBe(200)
      return (await response.json() as { result: { tools: { name: string }[]; content: { text: string }[]; isError?: boolean } }).result
    }
    const name = 'scry_artifact_publish'
    const listed = (await rpc('tools/list')).tools.find(tool => tool.name === name)
    expect(listed).toBeDefined()
    const input = { title: 'Design', kind: 'html', path: 'index.html' }
    const publish = (args: object) => rpc('tools/call', { name, arguments: args })
    await writeFile(join(daemon.workspace, input.path), '<h1>Hello</h1>')
    expect((await publish({ ...input, sessionKey: 'wrong' })).isError).toBe(true)
    expect((await publish({ ...input, path: '../index.html' })).isError).toBe(true)
    const result = await publish(input)
    expect(result.isError, result.content[0]?.text).not.toBe(true)
    const version = JSON.parse(result.content[0]!.text)
    expect(version).toMatchObject({ artifactId: expect.any(String), versionId: expect.any(String) })
    await writeFile(join(daemon.workspace, input.path), '<h1>Updated</h1>')
    const updated = await publish({ ...input, artifactId: version.artifactId })
    const next = JSON.parse(updated.content[0]!.text)
    expect(next.artifactId).toBe(version.artifactId)
    expect(next.versionId).not.toBe(version.versionId)
    const versions = await listArtifacts(daemon.userDataDir, conversationId, daemon.workspace)
    expect(versions).toMatchObject([{ ...next, runId }, { ...version, runId }])
    const read = (versionId: string) => readArtifact(daemon.userDataDir, daemon.workspace, { conversationId, versionId })
    expect((await read(version.versionId)).content).toBe('<h1>Hello</h1>')
    expect((await read(next.versionId)).content).toBe('<h1>Updated</h1>')
  } finally {
    await daemon.dispose()
  }
}, 60_000)
