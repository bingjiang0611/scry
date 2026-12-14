import 'reflect-metadata'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon, type TestDaemon } from './host-process.harness'
import { writeRecorderContentCopies } from '../shared/turn-capture/content-store'
import { appTraceContentRoot } from '../main/trace-tool-content'

afterEach(cleanupTempDirs)


async function withDaemon(test: (daemon: TestDaemon) => Promise<void>): Promise<void> {
  const daemon = await startTestDaemon()
  try { await test(daemon) } finally { await daemon.dispose() }
}

const text = (page: { dataBase64: string }): string => Buffer.from(page.dataBase64, 'base64').toString('utf8')

describe('daemon trace content and command local ops', () => {
  it('reads app trace bodies from the daemon userData for the validated workspace only', async () => {
    await withDaemon(async (daemon) => {
      const ref = await writeRecorderContentCopies([appTraceContentRoot(daemon.userDataDir, daemon.workspace)], 'trace body', 'utf8')
      const served = await daemon.localOp('recorderContent', 'recorderContentPage', [{ source: 'app-trace', ref }, daemon.workspace])
      expect(text(served.result)).toBe('trace body')
      expect(served.result).toMatchObject({ offset: 0, totalBytes: ref.bytes, hasMore: false })
      mkdirSync(join(daemon.root, 'outside'))
      const outside = realpathSync(join(daemon.root, 'outside'))
      for (const cwd of [outside, join(daemon.workspace, '..', 'outside'), 'relative', 42]) {
        expect(await daemon.localOp('recorderContent', 'recorderContentPage', [{ source: 'app-trace', ref }, cwd]))
          .toEqual({ error: 'recorder_workspace_unavailable' })
      }
    })
  }, 30_000)

  it('reads nothing but the App trace, even for its known workspace', async () => {
    await withDaemon(async (daemon) => {
      const ref = await writeRecorderContentCopies([appTraceContentRoot(daemon.userDataDir, daemon.workspace)], 'trace body', 'utf8')
      expect(await daemon.localOp('recorderContent', 'recorderContentPage', [{ ref }, daemon.workspace]))
        .toEqual({ error: 'invalid_content_source' })
    })
  }, 30_000)

  it('answers the command catalog as the Provider reports it, never an empty list for unavailable', async () => {
    await withDaemon(async (daemon) => {
      const listed = await daemon.localOp('providerCommands', 'listCommands', [{ providerId: 'codex', cwd: daemon.workspace }])
      expect(listed).toEqual({ result: {
        providerId: 'codex', cwd: daemon.workspace, mode: 'none', state: 'unsupported', data: null, reason: '该 Provider 没有可嵌入的命令目录'
      } })
      expect(await daemon.localOp('providerCommands', 'listCommands', [{ providerId: 'claude', cwd: daemon.workspace }])).toEqual({ error: expect.stringContaining('not registered') })
    })
  }, 30_000)
})
