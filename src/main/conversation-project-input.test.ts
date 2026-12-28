import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConversationService, type ManagedConversationStart } from './conversation-service'
import { hash, sendTurn, sideChatFixture, type SideChatFixture } from './conversation-side-chat.fixture'
import { HistoricalInput, historicalInputPrefix } from './providers/historical-input'

let fixture: SideChatFixture
beforeEach(async () => { fixture = await sideChatFixture() })
afterEach(async () => { await fixture.cleanup() })

async function prepare(project: boolean, providerId: 'codex' | 'claude', text: string) {
  const coordinator = vi.fn(() => text)
  const starts: ManagedConversationStart[] = []
  const service = new ConversationService({
    store: fixture.store, projectCoordinator: coordinator,
    resolveContinuationKey: async () => 'identity',
    supportsHistoricalInput: () => true,
    startAppRun: async (request, { managedConversation }) => {
      starts.push(managedConversation)
      expect(request.prompt).toBe('original input')
      return { runId: managedConversation.runId }
    }
  })
  const { id } = project ? await service.openProjectMain(fixture.cwd) : await service.create(fixture.cwd)
  const preview = await service.preview(id, { providerId })
  const request = { providerId, conversationId: id, prompt: 'original input', commandId: randomUUID(),
    expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey,
    selectedItems: preview.missingItems.map(item => item.ref) }
  expect(await service.send(request)).toMatchObject({ status: 'accepted' })
  const managed = starts[0]
  const prepared = managed.prepareInput([])
  expect(prepared.prompt).toBe(request.prompt)
  return { prepared, managed, service, request, starts, coordinator }
}

it('keeps the typed message and replay identity intact while proving the actual project input', async () => {
  const { prepared, managed, service, request, starts, coordinator } = await prepare(true, 'codex', 'project note')
  const note = managed.projectInput?.('ledger-run')
  expect(coordinator).toHaveBeenCalledWith(request.conversationId, fixture.cwd, 'ledger-run', request.prompt)
  expect(note?.text).toBe('project note')
  const outgoing = 'project note\n\noriginal input'
  expect(note?.inputTextHash).toBe(hash(outgoing))
  const input = new HistoricalInput({
    runId: managed.runId, attachments: [], emit: () => {},
    prompt: prepared.prompt, trackInputReceipt: true, expectedInputTextHash: note?.inputTextHash, restartNote: note
  })
  expect(input.text(prepared.prompt)).toBe(outgoing)
  expect(() => input.text('changed')).toThrow()
  input.attempting(outgoing)
  expect(() => input.attempting(outgoing)).toThrow()
  const page = await service.read(request.conversationId)
  expect(page.turns[0].submittedPrompt).toBe(request.prompt)
  expect(JSON.stringify(page)).not.toContain('project note')
  await expect(service.send(request)).rejects.toThrow('不会自动重发')
  managed.onProviderDispatchAttempt?.()
  expect(managed.projectInput?.('ledger-run')).toBeUndefined()
  input.accepted('native-session', 'codex_turn_start_response')
  await managed.onTerminal({
    status: 'completed', receipt: input.snapshot(), finalItems: [], archive: { sessionId: 'native-session' }
  })
  expect(await service.send(request)).toMatchObject({ status: 'accepted', disposition: 'duplicate' })
  expect(starts).toHaveLength(1)
  await expect(service.send({ ...request, prompt: 'changed' })).rejects.toThrow()
})

it('binds a project note to the actual input after a Provider change without editing the frozen history', async () => {
  fixture.providerId = 'qoder'
  const main = await fixture.service.openProjectMain(fixture.cwd)
  await sendTurn(fixture, main.id, randomUUID(), 'frozen request')
  const { managed, prepared } = await prepare(true, 'codex', 'project note')
  const history = managed.historicalContext!
  expect(history.text).toContain('frozen request')
  const note = managed.projectInput?.('ledger-run')
  const input = new HistoricalInput({
    runId: managed.runId, attachments: [], emit: () => {},
    prompt: prepared.prompt, historicalContext: history, restartNote: note, expectedInputTextHash: note?.inputTextHash
  })
  const text = input.text(prepared.prompt)
  expect(text).toBe(historicalInputPrefix(history) + 'project note\n\noriginal input')
  expect(history.text).not.toContain('project note')
  expect(note?.inputTextHash).toBe(hash(text))
  expect((await fixture.store.required(main.id)).turns).toHaveLength(2)
})

it('drops optional coordination when it would exhaust the input budget', async () => {
  const { managed, prepared } = await prepare(true, 'codex', 'x'.repeat(128_000))
  expect(managed.projectInput?.('ledger-run')).toBeUndefined()
  expect(prepared.inputTextHash).toBe(hash('original input'))
})

it('keeps a user message usable if the optional progress snapshot is unavailable', async () => {
  const { managed, prepared, coordinator } = await prepare(true, 'codex', 'unused')
  coordinator.mockImplementation(() => { throw new Error('projection unavailable') })
  expect(managed.projectInput?.('ledger-run')).toBeUndefined()
  expect(prepared.inputTextHash).toBe(hash('original input'))
})

it.each([[false, 'codex'], [true, 'claude']] as const)('leaves normal or unsupported inputs unchanged (%s, %s)',
  async (project, provider) => {
    const { prepared, managed, coordinator } = await prepare(project, provider, 'private note')
    expect(managed.projectInput?.('ledger-run')).toBeUndefined()
    expect(coordinator).not.toHaveBeenCalled()
    expect(prepared.inputTextHash).toBe(hash('original input'))
  })
