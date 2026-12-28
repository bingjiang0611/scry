import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { once } from 'node:events'
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDaemonHostProcess } from './host-process'
import { MemoryOutputStore, call, cleanupTempDirs, tempDir } from './host-process.fixtures'
import { createProjectStore, createRecentFoldersStore } from '../main/app-store'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import { REMOTE_PROTOCOL_VERSION } from '../shared/desktop-remote'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { scopedNativeSessionKey } from '../host-runtime/orchestration/native-session-lookup'


async function enrollLocal(
  service: Awaited<ReturnType<typeof createDaemonHostProcess>>['service'],
  deviceLabel: string
) {
  const id = await generateDesktopDeviceIdentity()
  const grant = await service.enrollLocalDevice({ csrPEM: id.csrPEM, deviceLabel }, () => true)
  return { keyPEM: id.keyPEM, certPEM: grant.certificatePEM, deviceId: grant.deviceId }
}

async function pairRemoteDesktop(service: Awaited<ReturnType<typeof createDaemonHostProcess>>['service']) {
  const id = await generateDesktopDeviceIdentity()
  const { pairingId, secret } = await service.authority.begin()
  await service.authority.prove({ pairingId, secret, csrPEM: id.csrPEM, deviceLabel: 'Mac2 W17' }, id.publicKeySHA256)
  const grant = await service.authority.confirmLocal(pairingId, id.publicKeySHA256)
  return { keyPEM: id.keyPEM, certPEM: grant.certificatePEM, deviceId: grant.deviceId }
}

async function openKeepAliveSocket(socketPath: string, ca: string, cert: string, key: string) {
  const raw = netConnect(socketPath)
  await once(raw, 'connect')
  const socket: TLSSocket = tlsConnect({
    socket: raw, ca, cert, key,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', checkServerIdentity: () => undefined
  })
  await once(socket, 'secureConnect')
  let buffer = ''
  const waiters: Array<(line: string) => void> = []
  const lines: string[] = []
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    while (buffer.includes('\n')) {
      const idx = buffer.indexOf('\n')
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else lines.push(line)
    }
  })
  const nextLine = () => lines.length > 0
    ? Promise.resolve(lines.shift()!)
    : new Promise<string>((resolve, reject) => {
      const onEnd = () => reject(new Error('socket_closed'))
      socket.once('close', onEnd)
      waiters.push((line) => { socket.off('close', onEnd); resolve(line) })
    })
  return {
    socket,
    async request(req: Record<string, unknown>) {
      socket.write(`${JSON.stringify({ protocol: REMOTE_PROTOCOL_VERSION, keepAlive: true, ...req })}\n`)
      return JSON.parse(await nextLine()) as Record<string, any>
    },
    destroy() { socket.destroy() }
  }
}

async function callTcp(port: number, ca: string, cert: string, key: string, request: Record<string, unknown>) {
  const socket: TLSSocket = tlsConnect({
    host: '127.0.0.1', port, ca, cert, key,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', checkServerIdentity: () => undefined
  })
  await once(socket, 'secureConnect')
  socket.write(`${JSON.stringify({ protocol: REMOTE_PROTOCOL_VERSION, ...request })}\n`)
  let buffer = ''
  for await (const chunk of socket) { buffer += (chunk as Buffer).toString('utf8'); if (buffer.includes('\n')) break }
  socket.destroy()
  return JSON.parse(buffer.split('\n')[0]) as Record<string, any>
}

describe('daemon remote session actions & bridged workbench shell ops (W17)', () => {
  afterEach(() => cleanupTempDirs())

  async function startFixture(options: { archived?: boolean } = {}) {
    const userDataDir = tempDir()
    const daemonStateDirectory = tempDir()
    const workspace = realpathSync(tempDir())
    const unauthorized = realpathSync(tempDir())
    writeFileSync(join(workspace, 'note.txt'), 'hello w17\n')
    writeFileSync(join(unauthorized, 'secret.txt'), 'nope\n')
    writeFileSync(join(userDataDir, 'recent-folders.json'), JSON.stringify([workspace]))
    writeFileSync(join(userDataDir, 'app-sessions.json'), JSON.stringify([{
      sessionId: 'w17-sess-1',
      externalSessionId: 'w17-sess-1',
      runId: 'w17-run-1',
      providerId: 'codex',
      runtimeProvider: 'codex_cli',
      cwd: workspace,
      preview: 'original preview',
      ts: Date.now(),
      ...(options.archived ? { archivedAt: Date.now() } : {})
    }]))
    const host = await createDaemonHostProcess({
      userDataDir,
      daemonStateDirectory,
      appPath: process.cwd(),
      resourcesPath: tempDir(),
      appVersion: '0.2.250',
      isPackaged: false,
      createOutputStore: () => new MemoryOutputStore()
    })
    const payload = {
      sessionKey: scopedNativeSessionKey({ sessionId: 'w17-sess-1', provider: 'codex', profile: null, cwd: workspace }),
      provider: 'codex', profile: null, cwd: workspace,
      catalog: { nativeSessionId: 'w17-sess-1', projectCwd: workspace, preview: 'original preview', runtimeProvider: 'codex_cli' as const }
    }
    expect(host.orchestrationAuthority!.sink.execute({
      type: 'session.discover', commandId: 'discover:w17-sess-1', actor: 'system', scope: 'system', at: Date.now(),
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    await host.service.beginDesktopPairing()
    const status = host.service.desktopStatus()
    if (!status.enabled) throw new Error('desktop listener did not enable')
    return { host, userDataDir, workspace, unauthorized, runPort: status.runPort, ca: host.service.caCertificatePEM }
  }

  it('declares sessionActions/sessionFork/sessionDelete and enforces remote authorization & archive-only delete', async () => {
    const { host, workspace, unauthorized, runPort, ca } = await startFixture()
    try {
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(runPort, ca, peer.certPEM, peer.keyPEM, req)

      const info = await remote({ op: 'desktop', query: { kind: 'info' } })
      expect(info.desktop.sessionActions).toBe(true)
      expect(info.desktop.sessionFork).toBe(true)
      expect(info.desktop.sessionDelete).toBe(true)

      const ctx = { cwd: workspace, providerId: 'codex', externalSessionId: 'w17-sess-1' }

      const renamed = await remote({ op: 'sessionAction', context: ctx, action: { kind: 'rename', title: 'Renamed W17' } })
      expect(renamed.sessionAction).toBe(true)
      const pinned = await remote({ op: 'sessionAction', context: ctx, action: { kind: 'pin', pinned: true } })
      expect(pinned.sessionAction).toBe(true)

      const sessionsAfterPin = await remote({ op: 'sessions' })
      const row = sessionsAfterPin.sessions.find((s: { sessionId: string }) => s.sessionId === 'w17-sess-1')
      expect(row.label).toBe('Renamed W17')
      expect(row.pinnedAt).toBeTypeOf('number')

      const badWorkspace = await remote({
        op: 'sessionAction',
        context: { cwd: unauthorized, providerId: 'codex', externalSessionId: 'w17-sess-1' },
        action: { kind: 'pin', pinned: false }
      })
      expect(badWorkspace.error).toBeTruthy()

      const unconfirmed = await remote({
        op: 'sessionDelete',
        request: { providerId: 'codex', cwd: workspace, externalSessionId: 'w17-sess-1', confirmed: false }
      })
      expect(unconfirmed.error).toBe('invalid_session_delete')

      const unarchived = await remote({
        op: 'sessionDelete',
        request: { providerId: 'codex', cwd: workspace, externalSessionId: 'w17-sess-1', confirmed: true }
      })
      expect(unarchived.error).toContain('远程删除只允许已存档会话')

      const archived = await remote({ op: 'sessionAction', context: ctx, action: { kind: 'archive', archived: true } })
      expect(archived.sessionAction).toBe(true)
      const deleted = await remote({
        op: 'sessionDelete',
        request: { providerId: 'codex', cwd: workspace, externalSessionId: 'w17-sess-1', confirmed: true }
      })
      expect(deleted.error).toBeUndefined()
      expect(deleted.sessionDelete?.ok).toBe(true)

      const badFork = await remote({
        op: 'sessionFork',
        request: {
          providerId: 'codex', cwd: unauthorized, sourceSessionId: 's', sourceRunId: 'r',
          sourceProviderTurnId: 't', sourceForkTurnId: 'f'
        }
      })
      expect(badFork.error).toBeTruthy()
      expect(badFork.error).not.toBe('desktop_session_fork_unsupported')

      await host.service.revokeDevice(peer.deviceId)
      const revoked = await remote({ op: 'sessionAction', context: ctx, action: { kind: 'pin', pinned: false } })
      expect(revoked.error).toBe('device_not_authorized')
    } finally {
      await host.dispose()
    }
  }, 30_000)

  it('authorizes a paired device that directly deletes an archived session', async () => {
    const { host, workspace, runPort, ca } = await startFixture({ archived: true })
    try {
      const peer = await pairRemoteDesktop(host.service)
      const deleted = await callTcp(runPort, ca, peer.certPEM, peer.keyPEM, {
        op: 'sessionDelete',
        request: { providerId: 'codex', cwd: workspace, externalSessionId: 'w17-sess-1', confirmed: true }
      })
      expect(deleted.error).toBeUndefined()
      expect(deleted.sessionDelete?.ok).toBe(true)
      expect(host.orchestrationAuthority!.sink.listEvents().filter((event) => event.type === 'session.deleted')).toHaveLength(1)
    } finally {
      await host.dispose()
    }
  }, 30_000)

  it('bridges openPath & trashItem via primary App only, and reports honest absence when App is disconnected', async () => {
    const { host, workspace, runPort, ca } = await startFixture()
    const opened: string[] = []
    const trashed: string[] = []
    let appSock: Awaited<ReturnType<typeof openKeepAliveSocket>> | undefined
    try {
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(runPort, ca, peer.certPEM, peer.keyPEM, req)

      const absentInfo = await remote({ op: 'desktop', query: { kind: 'info' } })
      expect(absentInfo.desktop.workbenchOps).toEqual({ openPath: false, trashItem: false })
      const absentOpen = await remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceOpenExternal', args: [{ cwd: workspace, path: 'note.txt' }] }
      })
      expect(absentOpen.error).toBe('desktop_workbench_operation_unavailable:openPath')
      const absentTrash = await remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceTrash', args: [{ cwd: workspace, path: 'note.txt' }] }
      })
      expect(absentTrash.error).toBe('desktop_workbench_operation_unavailable:trashItem')
      expect(existsSync(join(workspace, 'note.txt'))).toBe(true)

      const nonPrimary = await enrollLocal(host.service, 'non-primary-helper')
      const hijacked = await call(host.channel.socketPath, ca, nonPrimary.certPEM, nonPrimary.keyPEM, {
        op: 'executionTargetWork', waitMs: 50
      })
      expect(hijacked.error).toBe('execution_target_bridge_unauthorized')
      expect((await remote({ op: 'desktop', query: { kind: 'info' } })).desktop.workbenchOps).toEqual({ openPath: false, trashItem: false })

      const appPeer = await enrollLocal(host.service, 'Scry App')
      appSock = await openKeepAliveSocket(host.channel.socketPath, ca, appPeer.certPEM, appPeer.keyPEM)
      let pollLoop = appSock.request({ op: 'executionTargetWork', waitMs: 15_000 })
      await new Promise((r) => setTimeout(r, 80))

      const liveInfo = await remote({ op: 'desktop', query: { kind: 'info' } })
      expect(liveInfo.desktop.workbench).toBe(1)
      expect(liveInfo.desktop.workbenchOps).toBeUndefined()

      const openPromise = remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceOpenExternal', args: [{ cwd: workspace, path: 'note.txt' }] }
      })
      const batch1 = await pollLoop
      expect(batch1.calls).toHaveLength(1)
      expect(batch1.calls[0].method).toBe('shellOpenPath')
      expect(batch1.calls[0].input).toEqual({ path: join(workspace, 'note.txt') })
      opened.push(batch1.calls[0].input.path)
      await appSock.request({ op: 'executionTargetResult', callId: batch1.calls[0].callId, ok: true, result: null })
      const openReply = await openPromise
      expect(openReply.error).toBeUndefined()
      expect(opened).toEqual([join(workspace, 'note.txt')])

      const escapeReply = await remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceTrash', args: [{ cwd: workspace, path: '../escape.txt' }] }
      })
      expect(escapeReply.error).toBeTruthy()
      expect(trashed).toEqual([])

      pollLoop = appSock.request({ op: 'executionTargetWork', waitMs: 15_000 })
      await new Promise((r) => setTimeout(r, 50))
      const trashPromise = remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceTrash', args: [{ cwd: workspace, path: 'note.txt' }] }
      })
      const batch2 = await pollLoop
      expect(batch2.calls).toHaveLength(1)
      expect(batch2.calls[0].method).toBe('shellTrashItem')
      expect(batch2.calls[0].input).toEqual({ path: join(workspace, 'note.txt') })
      trashed.push(batch2.calls[0].input.path)
      await appSock.request({ op: 'executionTargetResult', callId: batch2.calls[0].callId, ok: true, result: null })
      const trashReply = await trashPromise
      expect(trashReply.error).toBeUndefined()
      expect(trashed).toEqual([join(workspace, 'note.txt')])

      appSock.destroy()
      appSock = undefined
      await new Promise((r) => setTimeout(r, 80))
      const disconnectedInfo = await remote({ op: 'desktop', query: { kind: 'info' } })
      expect(disconnectedInfo.desktop.workbenchOps).toEqual({ openPath: false, trashItem: false })
      const afterDisconnect = await remote({
        op: 'desktopWorkbench',
        query: { surface: 'workspace', cwd: workspace, method: 'workspaceOpenExternal', args: [{ cwd: workspace, path: 'note.txt' }] }
      })
      expect(afterDisconnect.error).toBe('desktop_workbench_operation_unavailable:openPath')
    } finally {
      appSock?.destroy()
      await host.dispose()
    }
  }, 30_000)

  it('rejects workspace escapes in the daemon before anything reaches the App bridge', async () => {
    const { host, workspace, unauthorized, runPort, ca } = await startFixture()
    symlinkSync(join(unauthorized, 'secret.txt'), join(workspace, 'link-out'))
    let appSock: Awaited<ReturnType<typeof openKeepAliveSocket>> | undefined
    try {
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(runPort, ca, peer.certPEM, peer.keyPEM, req)
      const appPeer = await enrollLocal(host.service, 'Scry App')
      appSock = await openKeepAliveSocket(host.channel.socketPath, ca, appPeer.certPEM, appPeer.keyPEM)
      const poll = appSock.request({ op: 'executionTargetWork', waitMs: 1_500 })
      await new Promise((r) => setTimeout(r, 80))
      const cases: Array<[string, string, string]> = [
        ['workspaceTrash', '../escape.txt', '工作区路径不能越过根目录'],
        ['workspaceOpenExternal', '../escape.txt', '工作区路径不能越过根目录'],
        ['workspaceTrash', 'link-out', '符号链接目标不能越过工作区'],
        ['workspaceOpenExternal', 'link-out', '符号链接目标不能越过工作区']
      ]
      for (const [method, path, message] of cases) {
        const reply = await remote({
          op: 'desktopWorkbench',
          query: { surface: 'workspace', cwd: workspace, method, args: [{ cwd: workspace, path }] }
        })
        expect(String(reply.error), `${method} ${path}`).toContain(message)
      }
      const batch = await poll
      expect(batch.calls ?? []).toEqual([])
      expect(existsSync(join(unauthorized, 'secret.txt'))).toBe(true)
    } finally {
      appSock?.destroy()
      await host.dispose()
    }
  }, 30_000)

  it('declares projectActions, syncs project rename/pin/remove on the host, and groups managed worktree sessions under projectCwd', async () => {
    const { host, userDataDir, workspace, unauthorized, runPort, ca } = await startFixture()
    const worktreeDir = join(realpathSync(userDataDir), 'worktrees', 'a'.repeat(64), '4c2ad716-c6b7-4d9b-8f31-bf6d823388ef')
    mkdirSync(worktreeDir, { recursive: true })
    const canonicalWorktree = realpathSync(worktreeDir)
    writeFileSync(join(userDataDir, 'app-sessions.json'), JSON.stringify([
      {
        sessionId: 'w17-sess-1',
        externalSessionId: 'w17-sess-1',
        runId: 'w17-run-1',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        cwd: workspace,
        preview: 'original preview',
        ts: Date.now()
      },
      {
        sessionId: 'w17-wt-sess',
        externalSessionId: 'w17-wt-sess',
        runId: 'w17-wt-run',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        cwd: canonicalWorktree,
        projectCwd: workspace,
        preview: 'worktree task',
        ts: Date.now() + 1
      },
      {
        sessionId: 'w17-arch-sess',
        externalSessionId: 'w17-arch-sess',
        runId: 'w17-arch-run',
        providerId: 'codex',
        runtimeProvider: 'codex_cli',
        cwd: workspace,
        preview: 'archived task',
        ts: Date.now() - 10,
        archivedAt: Date.now() - 5
      }
    ]))
    try {
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(runPort, ca, peer.certPEM, peer.keyPEM, req)

      const info = await remote({ op: 'desktop', query: { kind: 'info' } })
      expect(info.desktop.projectActions).toBe(true)

      const initialSnapshot = await remote({ op: 'catalogSnapshot' })
      expect(initialSnapshot.catalogSnapshot.projects.map((p: { path: string }) => p.path)).toEqual([workspace])
      expect(initialSnapshot.catalogSnapshot.projects.some((p: { path: string }) => p.path === canonicalWorktree)).toBe(false)

      const sessions = await remote({ op: 'sessions' })
      const worktreeRow = sessions.sessions.find((s: { sessionId: string }) => s.sessionId === 'w17-wt-sess')
      expect(worktreeRow).toMatchObject({ cwd: canonicalWorktree, projectCwd: workspace })

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'rename', name: '  Trade Telemetry  ' } })).projectAction).toBe(true)
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: true } })).projectAction).toBe(true)

      const storedAfterEdit = createProjectStore(userDataDir).load().find((p) => p.cwd === workspace)
      expect(storedAfterEdit?.name).toBe('Trade Telemetry')
      expect(storedAfterEdit?.pinnedAt).toBeTypeOf('number')

      const updatedSnapshot = await remote({ op: 'catalogSnapshot', revision: initialSnapshot.catalogSnapshot.revision })
      expect(updatedSnapshot.catalogSnapshot.unchanged).toBeUndefined()
      expect(updatedSnapshot.catalogSnapshot.projects).toEqual([
        { path: workspace, label: 'Trade Telemetry', pinnedAt: storedAfterEdit!.pinnedAt }
      ])

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: false } })).projectAction).toBe(true)
      expect(createProjectStore(userDataDir).load().find((p) => p.cwd === workspace)?.pinnedAt).toBeUndefined()

      const badUnauthorized = await remote({ op: 'projectAction', cwd: unauthorized, action: { kind: 'rename', name: 'Nope' } })
      expect(badUnauthorized.error).toBeTruthy()
      const badWorktree = await remote({ op: 'projectAction', cwd: canonicalWorktree, action: { kind: 'rename', name: 'Nope' } })
      expect(badWorktree.error).toBe('invalid_project_action')
      const badEmptyName = await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'rename', name: '   ' } })
      expect(badEmptyName.error).toBe('invalid_project_action')

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'remove' } })).projectAction).toBe(true)
      expect(createProjectStore(userDataDir).load().find((p) => p.cwd === workspace)?.removedAt).toBeTypeOf('number')
      expect(createRecentFoldersStore(userDataDir).load()).not.toContain(workspace)

      const afterRemoveSnapshot = await remote({ op: 'catalogSnapshot' })
      expect(afterRemoveSnapshot.catalogSnapshot.projects).toEqual([])
      expect(afterRemoveSnapshot.catalogSnapshot.removedProjectPaths).toEqual([workspace])

      const activeAfterRemove = await remote({ op: 'sessions' })
      expect(activeAfterRemove.sessions).toEqual([])
      const withArchived = await remote({ op: 'sessionsPage', includeArchived: true })
      expect(withArchived.sessionsPage.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(['w17-arch-sess'])

      // Stale rename/pin after removal must not resurrect the removed project.
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'rename', name: 'Ghost' } })).projectAction).toBe(false)
      expect(createProjectStore(userDataDir).load().find((p) => p.cwd === workspace)?.removedAt).toBeTypeOf('number')

      await host.service.revokeDevice(peer.deviceId)
      const revoked = await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'remove' } })
      expect(revoked.error).toBe('device_not_authorized')
    } finally {
      await host.dispose()
    }
  }, 30_000)

  it('keeps a main checkout manageable when an earlier prepare from a linked worktree recorded it as a target, while a real linked worktree stays invalid', async () => {
    const userDataDir = tempDir()
    const daemonStateDirectory = tempDir()
    const workspace = realpathSync(tempDir())
    const linked = realpathSync(tempDir())
    const commonDir = join(workspace, '.git')
    mkdirSync(join(commonDir, 'worktrees', 'linked'), { recursive: true })
    writeFileSync(join(linked, '.git'), `gitdir: ${join(commonDir, 'worktrees', 'linked')}\n`)
    const operationId = '11111111-1111-4111-8111-111111111111'
    const linkedOperationId = '22222222-2222-4222-8222-222222222222'
    const journal = (id: string, cwd: string, sourceId: string, targetId: string) => ({
      version: 1, commonDir, acknowledged: true, requestHash: 'a'.repeat(64),
      operation: { id, repositoryId: sourceId, action: 'prepareWorkspace', status: 'succeeded', message: 'prepared', startedAt: Date.now() },
      intent: { workspace: {
        phase: 'prepared',
        plan: { cwd, head: null, branchRef: null, worktreeId: 'b'.repeat(24), write: 'none' },
        prepared: { operationId: id, repositoryId: targetId, cwd, worktreeId: 'b'.repeat(24), head: null, branchRef: null }
      } }
    })
    mkdirSync(join(userDataDir, 'source-control', 'operations'), { recursive: true })
    writeFileSync(join(userDataDir, 'source-control', 'operations', `${operationId}.json`),
      JSON.stringify(journal(operationId, workspace, 'c'.repeat(64), 'd'.repeat(64))))
    writeFileSync(join(userDataDir, 'source-control', 'operations', `${linkedOperationId}.json`),
      JSON.stringify(journal(linkedOperationId, linked, 'c'.repeat(64), 'e'.repeat(64))))
    const host = await createDaemonHostProcess({
      userDataDir, daemonStateDirectory, appPath: process.cwd(), resourcesPath: tempDir(),
      appVersion: '0.2.250', isPackaged: false, createOutputStore: () => new MemoryOutputStore()
    })
    try {
      await host.service.beginDesktopPairing()
      const status = host.service.desktopStatus()
      if (!status.enabled) throw new Error('desktop listener did not enable')
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(status.runPort, host.service.caCertificatePEM, peer.certPEM, peer.keyPEM, req)

      const snapshot = await remote({ op: 'catalogSnapshot' })
      expect(snapshot.catalogSnapshot.projects).toEqual([])

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: true } })).projectAction).toBe(true)
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'rename', name: 'Rate Native' } })).projectAction).toBe(true)
      const renamed = await remote({ op: 'catalogSnapshot' })
      expect(renamed.catalogSnapshot.projects.find((p: { path: string }) => p.path === workspace)?.label).toBe('Rate Native')
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'remove' } })).projectAction).toBe(true)
      expect(createProjectStore(userDataDir).load().find((p) => p.cwd === workspace)?.removedAt).toBeTypeOf('number')
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: true } })).error).toBeTruthy()

      expect((await remote({ op: 'projectAction', cwd: linked, action: { kind: 'pin', pinned: true } })).error).toBe('invalid_project_action')
    } finally {
      await host.dispose()
    }
  }, 30_000)

  it('revives a removed main checkout once a fresh prepare journal supersedes its removal', async () => {
    const userDataDir = tempDir()
    const daemonStateDirectory = tempDir()
    const workspace = realpathSync(tempDir())
    mkdirSync(join(workspace, '.git'), { recursive: true })
    const startedAt = Date.now()
    const operationId = '33333333-3333-4333-8333-333333333333'
    mkdirSync(join(userDataDir, 'source-control', 'operations'), { recursive: true })
    writeFileSync(join(userDataDir, 'source-control', 'operations', `${operationId}.json`), JSON.stringify({
      version: 1, commonDir: join(workspace, '.git'), acknowledged: true, requestHash: 'a'.repeat(64),
      operation: { id: operationId, repositoryId: 'c'.repeat(64), action: 'prepareWorkspace', status: 'succeeded', message: 'prepared', startedAt },
      intent: { workspace: {
        phase: 'prepared',
        plan: { cwd: workspace, head: null, branchRef: null, worktreeId: 'b'.repeat(24), write: 'none' },
        prepared: { operationId, repositoryId: 'd'.repeat(64), cwd: workspace, worktreeId: 'b'.repeat(24), head: null, branchRef: null, worktreeKind: 'main' }
      } }
    }))
    writeFileSync(join(userDataDir, 'projects.json'), JSON.stringify([
      { cwd: workspace, lastOpenedAt: startedAt - 2_000, removedAt: startedAt - 1_000 }
    ]))
    const host = await createDaemonHostProcess({
      userDataDir, daemonStateDirectory, appPath: process.cwd(), resourcesPath: tempDir(),
      appVersion: '0.2.250', isPackaged: false, createOutputStore: () => new MemoryOutputStore()
    })
    try {
      await host.service.beginDesktopPairing()
      const status = host.service.desktopStatus()
      if (!status.enabled) throw new Error('desktop listener did not enable')
      const peer = await pairRemoteDesktop(host.service)
      const remote = (req: Record<string, unknown>) => callTcp(status.runPort, host.service.caCertificatePEM, peer.certPEM, peer.keyPEM, req)

      const snapshot = await remote({ op: 'catalogSnapshot' })
      expect(snapshot.catalogSnapshot.projects.map((project: { path: string }) => project.path)).toEqual([workspace])
      expect(snapshot.catalogSnapshot.removedProjectPaths).toBeUndefined()

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'rename', name: 'Fresh Main' } })).projectAction).toBe(true)
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: true } })).projectAction).toBe(true)
      const renamed = await remote({ op: 'catalogSnapshot' })
      expect(renamed.catalogSnapshot.projects.find((project: { path: string }) => project.path === workspace)?.label).toBe('Fresh Main')
      expect(createProjectStore(userDataDir).load().find((project) => project.cwd === workspace)?.removedAt).toBeUndefined()

      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'remove' } })).projectAction).toBe(true)
      const removed = await remote({ op: 'catalogSnapshot' })
      expect(removed.catalogSnapshot.projects).toEqual([])
      expect(createProjectStore(userDataDir).load().find((project) => project.cwd === workspace)?.removedAt).toBeTypeOf('number')
      expect((await remote({ op: 'projectAction', cwd: workspace, action: { kind: 'pin', pinned: true } })).error).toBeTruthy()
    } finally {
      await host.dispose()
    }
  }, 30_000)
})
