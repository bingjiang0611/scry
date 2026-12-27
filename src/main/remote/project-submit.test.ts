import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseIntentRouting } from '../../host-runtime/orchestration/intent-routing'
import { dispatchRemoteRequest } from './inner-mtls-dispatch'
import type { HostController } from './host-controller'
import { parseRouting } from './host-controller-routing'
import { submitIntent, submitReceivedIntent, type SubmitDeps } from './host-controller-submit'
import { createRemoteRunBinding } from './remote-run-binding'

const peer = 'f'.repeat(64)
const rootId = randomUUID()
const projectChat = { rootId, conversationId: randomUUID() }
const route = { cwd: '/project', providerId: 'codex', permissionMode: 'default', prompt: 'check', projectChat } as const
const request = { intentId: randomUUID(), detail: JSON.stringify(route), projectSubmit: true } as const

function fixture() {
  const assertTarget = vi.fn(async () => {})
  const submit = vi.fn(async () => ({ runId: randomUUID(), seq: 1, status: 'recorded' }))
  const authorize = vi.fn()
  const authorizeWorkspace = vi.fn((): string => route.cwd)
  const pump = vi.fn()
  const deps = {
    authorizeDevice: authorize,
    gateway: { grantScope: () => 'remote' },
    dispatcher: { pump },
    immediateDispatch: { authorizeWorkspace },
    orchestration: { submitAsync: submit, assertProjectChatTarget: assertTarget, hasSubmitReceipt: () => false },
    scopedIntentId: (_peer: string, id: string) => id
  } as unknown as SubmitDeps
  return { deps, submit, assertTarget, authorize, authorizeWorkspace, pump }
}

afterEach(() => vi.unstubAllEnvs())

describe('projectSubmit', () => {
  it('passes the verified peer, queue claim and log to the same submission path', async () => {
    const submit = vi.fn(async () => ({ runId: 'ledger', seq: 1, status: 'recorded' }))
    const controller = { submitReceivedIntent: submit } as unknown as HostController
    const intent = { protocol: 3, op: 'projectSubmit', knownLogId: 'log', mode: 'queue' as const,
      intentId: request.intentId, detail: request.detail }
    await expect(dispatchRemoteRequest(controller, peer, intent)).resolves.toMatchObject({ runId: 'ledger' })
    expect(submit).toHaveBeenCalledWith(peer, { ...request, knownLogId: 'log', claimMode: 'queued' })
    await expect(dispatchRemoteRequest(controller, peer, { ...intent, actor: 'system' } as typeof intent))
      .resolves.toEqual({ error: 'invalid_request' })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('binds the exact managed child, never the root or a native session', async () => {
    const { deps, submit, assertTarget, pump } = fixture()
    expect(parseRouting(request.detail)).toMatchObject({ projectChat })
    expect(parseIntentRouting('ledger', request.detail)).toMatchObject({
      sessionKey: projectChat.conversationId, canonicalRunId: 'ledger', isConversationRun: true
    })
    await expect(submitReceivedIntent(deps, peer, request)).resolves.toMatchObject({ status: 'recorded' })
    expect(assertTarget).toHaveBeenCalledWith(route.cwd, projectChat)
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      grantScope: 'remote', peerCertSHA256: peer, detail: request.detail
    }), expect.any(Function))
    expect(pump).toHaveBeenCalledTimes(1)
  })

  it.each([
    { resume: 'native' }, { conversation: { conversationId: rootId, runId: randomUUID() } },
    { queueBehindRunId: randomUUID() }, { workspace: {} }, { forkLastTurn: {} }, { restartLastTurn: {} },
    { expectedExternalSessionId: 'old' }, { cwd: '' }, { cwd: '/project/../other' }, { cwd: 'relative' },
    { projectChat: null }, { projectChat: { ...projectChat, rootId: 'fake' } },
    { projectChat: { ...projectChat, grant: 'own' } }, { providerId: 'pi', agentProfileId: 'rotom:default' },
    { actor: 'system' }, { modelProviderId: 'orphan' }, { modelId: ' wrong ' }, { prompt: 'a\0b' }
  ])('never dispatches a conflicting or invalid route (%j)', async extra => {
    const { deps, submit, assertTarget } = fixture()
    const detail = JSON.stringify({ ...route, ...extra })
    expect(() => parseRouting(detail)).toThrow()
    await expect(submitReceivedIntent(deps, peer, { ...request, detail })).rejects.toThrow()
    expect(assertTarget).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('does not accept a project marker over the ordinary channel or a plain project submit', async () => {
    const { deps, submit } = fixture()
    const ordinary = { intentId: request.intentId, detail: request.detail }
    expect(() => submitIntent(deps, peer, ordinary)).toThrow('invalid_target')
    await expect(submitReceivedIntent(deps, peer, ordinary)).rejects.toThrow('invalid_target')
    await expect(submitReceivedIntent(deps, peer, { ...request, detail: JSON.stringify({ ...route, projectChat: undefined }) }))
      .rejects.toThrow('invalid_project_chat_target')
    expect(submit).not.toHaveBeenCalled()
  })

  it('does not borrow a local grant or fall back to an old host without project authority', async () => {
    const { deps, assertTarget, submit } = fixture()
    await expect(submitReceivedIntent({ ...deps, orchestration: undefined }, peer, request))
      .rejects.toThrow('project_chat_unavailable')
    vi.spyOn(deps.gateway, 'grantScope').mockReturnValue('local')
    await expect(submitReceivedIntent(deps, peer, request)).rejects.toThrow('device_not_authorized')
    expect(assertTarget).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  })

  it('checks attachment ownership with the authenticated peer and preserves the project target', async () => {
    const { deps, submit } = fixture()
    const attachment = {
      attachmentId: randomUUID(), intentId: request.intentId, index: 0, totalCount: 1,
      kind: 'image', mimeType: 'image/png', dataBase64: '', size: 1, name: 'pic.png', sha256: 'a'.repeat(64)
    }
    const validateReferences = vi.fn(async () => {})
    deps.attachmentStore = { validateReferences } as unknown as SubmitDeps['attachmentStore']
    const detail = JSON.stringify({ ...route, attachments: [attachment], attachmentPeer: 'e'.repeat(64) })
    await submitReceivedIntent(deps, peer, { ...request, detail })
    expect(validateReferences).toHaveBeenCalledWith(peer, request.intentId, [{ ...attachment, peer }])
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      detail: JSON.stringify({ ...route, attachments: [attachment], attachmentPeer: peer })
    }), expect.any(Function))
  })

  it('refuses withdrawn access, a changed canonical cwd and a different log before recording', async () => {
    const { deps, submit, assertTarget, authorizeWorkspace, authorize } = fixture()
    await expect(submitReceivedIntent(deps, peer, { ...request, knownLogId: 'wrong' })).rejects.toThrow('orchestration_log_changed')
    assertTarget.mockRejectedValueOnce(new Error('missing /private/untrusted/path'))
    await expect(submitReceivedIntent(deps, peer, request)).rejects.toThrow('invalid_project_chat_target')
    assertTarget.mockImplementationOnce(async () => { authorizeWorkspace.mockReturnValue('/other') })
    await expect(submitReceivedIntent(deps, peer, request)).rejects.toThrow()
    authorizeWorkspace.mockReturnValue(route.cwd)
    assertTarget.mockImplementationOnce(async () => { authorize.mockImplementation(() => { throw new Error('device_not_authorized') }) })
    await expect(submitReceivedIntent(deps, peer, request)).rejects.toThrow('device_not_authorized')
    expect(submit).not.toHaveBeenCalled()
  })

  it('refuses a request outside the current remote permission ceiling', async () => {
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'default')
    const { deps, submit } = fixture()
    const detail = JSON.stringify({ ...route, permissionMode: 'full_access' })
    await expect(submitReceivedIntent(deps, peer, { ...request, detail })).rejects.toThrow('invalid_project_chat_target')
    expect(submit).not.toHaveBeenCalled()
  })

  it('does not launch a new native run when a managed launch cannot be proven', async () => {
    const startAppRun = vi.fn(async () => ({ status: 'completed' as const, recording: 'committed' as const }))
    const start = createRemoteRunBinding({ startAppRun, messageLaunch: async () => undefined })
    const input = { runId: 'ledger', routing: route, grantScope: 'remote' as const, progress: vi.fn(), output: vi.fn() }
    await expect(start(input)).rejects.toThrow('invalid_message_target')
    await expect(start({ ...input, verifyProjectChat: async () => {} })).rejects.toThrow('invalid_message_target')
    expect(startAppRun).not.toHaveBeenCalled()
  })
})
