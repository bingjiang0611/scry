import { REMOTE_PROTOCOL_VERSION } from '../../shared/desktop-remote'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi, type MockInstance } from 'vitest'
import { DesktopRemoteClient } from './desktop-client'
import { decrypt, encrypt, setup, ssh } from './desktop-client-fixtures'

describe('DesktopRemoteClient receipt and mobile delivery', () => {
  it('explicitly reconciles a connection-wide blocker without replay and preserves the original diagnostic across restart', async () => {
    const runId = randomUUID()
    const fixture = await setup({ unknownIntent: true, resolveIntentResponse: () => ({ intent: { runId, state: 'cancelled' } }) })
    let restored: DesktopRemoteClient | undefined
    try {
      const paired = await fixture.client.pair({ label: 'remote', ssh, invitation: fixture.invitation })
      const id = paired.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const receipt = await fixture.client.submit(id, { context: { cwd: '/project-a', providerId: 'pi' }, prompt: 'original task' })
      expect(receipt).toMatchObject({ status: 'unknown', failure: 'network_down' })
      await expect(fixture.client.submit(id, { context: { cwd: '/project-b', providerId: 'claude' }, prompt: 'new task' })).rejects.toThrow('unknown_receipts_pending')
      await expect(fixture.client.intentStatus(id, receipt.intentId)).resolves.toEqual(receipt)
      const resolved = await fixture.client.resolveIntent(id, receipt.intentId)
      expect(resolved).toEqual({ ...receipt, status: 'recorded', runId })
      await expect(fixture.client.resolveIntent(id, receipt.intentId)).resolves.toEqual(resolved)
      const requests = fixture.tlsRequest.mock.calls.map(([call]) => call.request as { op?: string; intentId?: string })
      expect(requests.filter(request => request.op === 'resolveIntent')).toEqual([{ protocol: REMOTE_PROTOCOL_VERSION, op: 'resolveIntent', intentId: receipt.intentId }])
      expect(requests.filter(request => request.op === 'submit')).toHaveLength(1)
      expect(requests.some(request => request.op === 'stop')).toBe(false)
      await fixture.client.dispose()
      restored = new DesktopRemoteClient({ directory: fixture.directory, encrypt, decrypt })
      await expect(restored.intents(id)).resolves.toEqual([resolved])
    } finally { await restored?.dispose(); await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('keeps a submit unknown when a concurrent SSH channel failure cannot be attributed to that request', async () => {
    const fixture = await setup({ trackSubscribe: true })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let readStarted!: () => void
    const reading = new Promise<void>((resolve) => { readStarted = resolve })
    let submitStarted!: () => void
    const submitting = new Promise<void>((resolve) => { submitStarted = resolve })
    try {
      const paired = await fixture.client.pair({ label: 'remote', ssh, invitation: fixture.invitation })
      const id = paired.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      fixture.tlsRequest.mockImplementation(async (options) => {
        const request = options.request as { op?: string }
        // The startup status subscription reads on its own lane.
        if (request.op === 'subscribe') {
          readStarted()
          await gate
          fixture.setTunnelFailure('target_unreachable')
          throw new Error('desktop_tls_request_eof')
        }
        if (request.op === 'submit') {
          submitStarted()
          await gate
          await Promise.resolve()
          throw new Error('desktop_tls_request_eof')
        }
        throw new Error('unexpected_request')
      })
      const read = fixture.client.runStatus(id, randomUUID()).then(() => undefined, (error: unknown) => error)
      await reading
      const submit = fixture.client.submit(id, { context: { cwd: '/project-a', providerId: 'pi' }, prompt: 'possibly sent' })
      await submitting
      release()
      await expect(read).resolves.toMatchObject({ message: 'desktop_tls_request_eof' })
      await expect(submit).resolves.toMatchObject({ status: 'unknown', failure: 'desktop_tls_request_eof' })
      await expect(fixture.client.intents(id)).resolves.toMatchObject([{ status: 'unknown', failure: 'desktop_tls_request_eof' }])
    } finally {
      release?.()
      await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it.each([
    { response: () => ({ error: 'unknown_op' }), error: 'desktop_remote_unknown_op' },
    { response: () => { throw new Error('reply_lost') }, error: 'reply_lost' },
    { response: () => ({ intent: { runId: randomUUID(), state: 'invented' } }), error: 'invalid_intent_status_response' }
  ])('keeps the blocker if recovery fails: $error', async ({ response, error }) => {
    const fixture = await setup({ resolveIntentResponse: response })
    try {
      const paired = await fixture.client.pair({ label: 'remote', ssh, invitation: fixture.invitation })
      const id = paired.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const receipt = await fixture.client.submit(id, { context: { cwd: '/project-a', providerId: 'pi' }, prompt: 'original' })
      await expect(fixture.client.resolveIntent(id, receipt.intentId)).rejects.toThrow(error)
      await expect(fixture.client.intents(id)).resolves.toEqual([receipt])
      await expect(fixture.client.submit(id, { context: { cwd: '/project-b', providerId: 'claude' }, prompt: 'new' })).rejects.toThrow('unknown_receipts_pending')
      const persisted = JSON.parse(decrypt(await readFile(join(fixture.directory, 'desktop-client.state'))))
      expect(persisted.intents).toEqual([receipt])
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('persists before concurrent duplicates can dispatch and preserves uncertainty across repeated lost replies', async () => {
    const fixture = await setup({ submitResponse: () => { throw new Error('reply_lost') }, unknownIntent: true })
    let release!: () => void
    let arrived!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const writing = new Promise<void>((resolve) => { arrived = resolve })
    let writeSpy: MockInstance | undefined
    try {
      const pending = await fixture.client.pair({ label: 'Target', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const target = (await fixture.client.executionTargets())[0]!
      const phoneIntentId = randomUUID()
      const input = { target, phonePeerFingerprint: 'a'.repeat(64), phoneIntentId, payloadHash: 'b'.repeat(64),
        request: { op: 'submit', intentId: phoneIntentId, detail: '{"cwd":"/workspace","providerId":"pi"}' } }
      const original = fs.writeFile.bind(fs)
      writeSpy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => { arrived(); await blocked; return original(...args) })
      const first = fixture.client.mobileSubmit(input)
      await writing
      const duplicate = fixture.client.mobileSubmit(input)
      await Promise.resolve()
      expect(fixture.tlsRequest.mock.calls.filter((call) => (call[0].request as { op?: string }).op === 'submit')).toHaveLength(0)
      release()
      await expect(first).resolves.toEqual({ error: 'target_delivery_unknown' })
      await expect(duplicate).resolves.toEqual({ error: 'target_delivery_unknown' })
      const calls = fixture.tlsRequest.mock.calls.filter((call) => (call[0].request as { op?: string }).op === 'submit')
      expect(calls).toHaveLength(2)
      expect((calls[0][0].request as { intentId: string }).intentId).toBe((calls[1][0].request as { intentId: string }).intentId)
      expect(await fixture.client.intents(id)).toHaveLength(1)
    } finally {
      release?.(); writeSpy?.mockRestore()
      await fixture.client.dispose(); await fs.rm(fixture.directory, { recursive: true, force: true })
    }
  })

  it.each([undefined, 1, 2])('requires subscribe version 1 before announcing or forwarding to a target (%s)', async (subscribe) => {
    const reply = { subscribe: { hostId: 'mac2', logId: 'log-1', seq: 1, mode: 'idle' } }
    const fixture = await setup({ subscribe, subscribeResponse: () => reply })
    try {
      const paired = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
      await fixture.client.finishPairing(paired.connection.id)
      const request = { op: 'subscribe', views: ['sessions', 'activeRuns'], waitMs: 20_000 }
      if (subscribe === 1) {
        await fixture.client.connect(paired.connection.id)
        const [target] = await fixture.client.executionTargets()
        expect(target).toHaveProperty('subscribe', 1)
        await expect(fixture.client.mobileRequest(target, request)).resolves.toEqual(reply)
        expect(fixture.tlsRequest.mock.calls.filter(([value]) => (value.request as { op?: string }).op === 'subscribe')).toHaveLength(1)
      } else {
        await expect(fixture.client.connect(paired.connection.id)).rejects.toThrow('subscribe_unsupported')
        const [target] = await fixture.client.executionTargets()
        expect(target).not.toHaveProperty('subscribe')
        expect(target.state).toBe('disconnected')
        expect(fixture.tlsRequest.mock.calls.some(([value]) => (value.request as { op?: string }).op === 'subscribe')).toBe(false)
      }
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('rejects relayed managed-worktree submissions when the target host did not negotiate support', async () => {
    const fixture = await setup({ submitResponse: () => ({ runId: randomUUID(), status: 'recorded' }) })
    try {
      const pending = await fixture.client.pair({ label: 'Legacy target', ssh, invitation: fixture.invitation })
      await fixture.client.finishPairing(pending.connection.id)
      await fixture.client.connect(pending.connection.id)
      const target = (await fixture.client.executionTargets())[0]!
      const phoneIntentId = randomUUID()
      const detail = JSON.stringify({ cwd: '/workspace', providerId: 'pi', prompt: 'must not run', workspace: {
        operationId: randomUUID(), intent: { kind: 'current', repositoryId: 'a'.repeat(64), expectedRevision: 'b'.repeat(64) }
      } })
      await expect(fixture.client.mobileSubmit({ target, phonePeerFingerprint: 'a'.repeat(64), phoneIntentId,
        payloadHash: 'b'.repeat(64), request: { op: 'submit', intentId: phoneIntentId, detail } }))
        .rejects.toThrow('workspace_selection_unavailable')
      await expect(fixture.client.intents(pending.connection.id)).resolves.toEqual([])
      expect(fixture.tlsRequest.mock.calls.some(([value]) => (value.request as { op?: string }).op === 'submit')).toBe(false)
    } finally { await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('keeps one downstream key for equal target retries and target intent status, rejecting payload changes', async () => {
    const runId = randomUUID()
    const fixture = await setup({
      submitResponse: () => ({ runId, status: 'recorded' }),
      intentStatusResponse: () => ({ intent: { runId, state: 'recorded' } })
    })
    let reloaded: DesktopRemoteClient | undefined
    try {
      const pending = await fixture.client.pair({ label: 'Target', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const target = (await fixture.client.executionTargets())[0]!
      const phoneIntentId = randomUUID()
      const request = { op: 'submit', intentId: phoneIntentId, detail: '{"cwd":"/workspace","providerId":"pi"}' }
      const input = { target, phonePeerFingerprint: 'a'.repeat(64), phoneIntentId, payloadHash: 'b'.repeat(64), request }
      await expect(fixture.client.mobileSubmit(input)).resolves.toEqual({ runId, status: 'recorded' })
      // Simulate a Mac1 restart after the receipt was committed. The same
      // encrypted receipt supplies the downstream key; no fresh UUID is made.
      await fixture.client.dispose()
      reloaded = new DesktopRemoteClient({ directory: fixture.directory, encrypt, decrypt }, { openTunnel: fixture.openTunnel, tlsRequest: fixture.tlsRequest, openLane: fixture.openLane })
      await reloaded.connect(id)
      const reloadedTarget = (await reloaded.executionTargets())[0]!
      await expect(reloaded.mobileSubmit({ ...input, target: reloadedTarget })).resolves.toEqual({ runId, status: 'duplicate' })
      await expect(reloaded.mobileIntentStatus({ target: reloadedTarget, phonePeerFingerprint: input.phonePeerFingerprint, phoneIntentId })).resolves.toEqual({ intent: { runId, state: 'recorded' } })
      const submitCalls = fixture.tlsRequest.mock.calls.filter((call) => (call[0].request as { op?: string }).op === 'submit')
      // A proven receipt needs no second submit. The persisted downstream key
      // is still used for reconciliation after the Mac1 process restarts.
      expect(submitCalls).toHaveLength(1)
      const downstreamId = (submitCalls[0][0].request as { intentId: string }).intentId
      expect(downstreamId).not.toBe(phoneIntentId)
      expect((await reloaded.intents(id))[0].intentId).toBe(downstreamId)
      await expect(reloaded.mobileSubmit({ ...input, target: reloadedTarget, payloadHash: 'c'.repeat(64) })).rejects.toThrow('intent_payload_conflict')
      expect(fixture.tlsRequest.mock.calls.filter((call) => (call[0].request as { op?: string }).op === 'submit')).toHaveLength(1)
    } finally { await reloaded?.dispose(); await fixture.client.dispose(); await rm(fixture.directory, { recursive: true, force: true }) }
  })

})

// D2: the desktop remote's "queue" send states its mode on the wire. A plain send keeps the host's
// own choice, so the request stays byte-identical to what older hosts already accept.
describe('DesktopRemoteClient submit dispatch mode', () => {
  async function connected(submitResponse: () => unknown) {
    const fixture = await setup({ submitResponse })
    const paired = await fixture.client.pair({ label: 'remote', ssh, invitation: fixture.invitation })
    const id = paired.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    return { fixture, id }
  }

  it('sends mode queue when the caller asked to wait behind the live run', async () => {
    const { fixture, id } = await connected(() => ({ runId: randomUUID(), status: 'recorded' }))
    try {
      const receipt = await fixture.client.submit(id, {
        context: { cwd: '/project-a', providerId: 'pi' }, prompt: 'queued task', mode: 'queue'
      })
      expect(receipt.status).toBe('recorded')
      const submits = fixture.tlsRequest.mock.calls
        .map(([call]) => call.request as { op?: string; mode?: string })
        .filter((request) => request.op === 'submit')
      expect(submits).toHaveLength(1)
      expect(submits[0]!.mode).toBe('queue')
    } finally { await rm(fixture.directory, { recursive: true, force: true }) }
  })

  it('keeps a plain send free of a mode field', async () => {
    const { fixture, id } = await connected(() => ({ runId: randomUUID(), status: 'recorded' }))
    try {
      await fixture.client.submit(id, { context: { cwd: '/project-a', providerId: 'pi' }, prompt: 'plain' })
      const submit = fixture.tlsRequest.mock.calls
        .map(([call]) => call.request as { op?: string; mode?: string })
        .find((request) => request.op === 'submit')
      expect(submit).toBeDefined()
      expect(submit).not.toHaveProperty('mode')
    } finally { await rm(fixture.directory, { recursive: true, force: true }) }
  })
})
