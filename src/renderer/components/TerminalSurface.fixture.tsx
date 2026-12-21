import { defineFixture } from '../fixture-kit'
import type { TerminalApi } from '../workbench-api'
import { TerminalSurface } from './TerminalSurface'

const stop = (): (() => void) => () => {}
const session = { id: 'terminal-fixture', pid: 4242, cwd: '/work/app', cols: 80, rows: 24, ownershipEpoch: 1, recording: 'available' as const }

const api = {
  terminalActive: async () => [],
  terminalStart: async () => session,
  terminalAttach: async () => ({ ...session, catchUp: { state: 'unavailable' as const, endOffset: 0 } }),
  terminalWrite: async () => undefined,
  terminalResize: async () => undefined,
  terminalReady: async () => true,
  terminalAck: async () => undefined,
  terminalClose: async () => true,
  terminalRecordingList: async () => ({ items: [], nextCursor: null, partial: false }),
  terminalRecordingRead: async () => ({ id: 'terminal-fixture', encoding: 'utf16le', data: '', offset: 0, nextOffset: 0, totalBytes: 0, hasMore: false, state: 'complete' }),
  terminalRecordingDelete: async () => undefined,
  onTerminalData: stop,
  onTerminalRecordingError: stop,
  onTerminalExit: stop
} as unknown as TerminalApi

export const shell = defineFixture({
  width: 720,
  height: 460,
  render: () => <TerminalSurface cwd="/work/app" active scopeId="fixture" api={api} />
})
