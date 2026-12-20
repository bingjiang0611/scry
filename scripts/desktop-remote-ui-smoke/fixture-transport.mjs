export function fixtureTransport(options) {
  const { openingOnly, measureOpening, structureOnly, composerHistoryOnly, lifecycleOnly, negativeUnknownReceiptControl } = options
  return `function fixtureCatalog() {
  if (state.catalogFailure) throw new Error('fixture catalog unavailable')
  const terminalFingerprint = state.sessionLastRunOutcome === 'completed' || state.sessionLastRunOutcome === 'failed'
    ? String(state.sessionLastRunId || '') + ':' + state.sessionLastRunOutcome : null
  if (!state.attentionInitialized) {
    state.attentionInitialized = true
    state.attentionFingerprint = terminalFingerprint
  } else if (!state.sessionActive && terminalFingerprint && terminalFingerprint !== state.attentionFingerprint) {
    state.unreadRemote = true
  }
  if (terminalFingerprint) state.attentionFingerprint = terminalFingerprint
  return structuredClone({ ...catalog,
    projects: catalog.projects.map(project => ({ ...project, label: project.label + (state.catalogRevision ? ' v2' : '') })),
    sessions: catalog.sessions.map(session => session.externalSessionId === 'old-native' ? { ...session, isActive: state.sessionActive, ts: state.sessionTs,
      ...(state.sessionPendingQuestions > 0 ? { pendingQuestions: state.sessionPendingQuestions } : {}),
      ...(state.sessionLastRunId ? { lastRunId: state.sessionLastRunId, lastRunOutcome: state.sessionLastRunOutcome } : {}) } : session),
    providers: (state.hideProvider ? [beta] : catalog.providers).map(provider => state.legacyProviderHost ? provider
      : ({ id: provider.id, label: provider.label, available: provider.available, observedAt: state.providerMetadataObservedAt, metadataRevision: state.providerMetadataRevision, ...(provider.forkSession === true ? { forkSession: true } : {}), ...(provider.agentProfileId ? { agentProfileId: provider.agentProfileId } : {}) })),
    providerDiscovery: state.legacyProviderHost ? undefined : 2,
    providerEvidence: state.legacyProviderHost ? 'legacy_host' : 'host_snapshot',
    managedWorktrees: state.oldWorktreeHost ? undefined : 1,
    directorySelection: state.oldDirectoryHost ? undefined : true,
    unreadSessionKeys: state.unreadRemote ? [JSON.stringify(['fixture-connection', 'claude', '', '/fixture/project-a', 'old-native'])] : []
  })
}
const remoteUpdateListeners = new Set()
function publishFixtureRemoteUpdate({ catalog: includeCatalog, runs, history } = {}) {
  const update = { connectionId: connection.id, ...(runs ? { runs: true } : {}), ...(history ? { history: true } : {}) }
  if (includeCatalog) {
    if (state.catalogFailure) update.stale = true
    else update.catalog = fixtureCatalog()
  }
  for (const listener of remoteUpdateListeners) listener(update)
}

// 一份固定的资源汇总：机器页要显示数字，不能靠「不可用」蒙混过去。
const machineSnapshot = (sampledAt) => ({
  sampledAt, uptimeSec: 3 * 86400, cpu: { percent: 34, cores: 10, load1: 2.5 },
  memory: { totalBytes: 17179869184, usedBytes: 9761284096, pressure: 'medium', swapUsedBytes: 2147483648, swapTotalBytes: 4294967296 },
  disks: [{ role: 'data', totalBytes: 1073741824000, freeBytes: 227633152000 }],
  scry: { daemon: { cpuPercent: 0.8, rssBytes: 220200960 }, providers: [
    { providerId: 'claude', processes: 2, cpuPercent: 12, rssBytes: 1258291200 },
    { providerId: 'qoder', processes: 1, cpuPercent: 2, rssBytes: 314572800 }] },
  runs: { active: 2, queued: 1 }
})
const api = {
  async hostMetrics(id) {
    state.targetMetricsCalls.push(id)
    if (state.targetMetricsUnsupported) throw new Error('desktop_host_metrics_unsupported')
    if (state.targetMetricsFailure) throw new Error('请求超时（2 秒）')
    return machineSnapshot(Date.now() - 3000)
  },
  async list() { state.listCalls++; await holdVisibilityRead('list'); if (state.listFailure) throw new Error('fixture connection read failed'); return [{ ...connection, state: state.connected ? 'connected' : 'disconnected', reconnecting: state.reconnecting }] },
  async pair() { throw new Error('pairing is outside this fixture') },
  async finishPairing() { throw new Error('pairing is outside this fixture') },
  async updateSsh(id, ssh) {
    state.updateSshCalls.push({ id, ssh })
    if (state.updateFailure) throw new Error('fixture secure storage failure')
    if (state.holdAddressUpdate) await new Promise(resolve => { window.releaseAddressUpdate = resolve })
    connection.ssh = { ...ssh }
    state.connected = false
  },
  async connect() {
    state.connectCalls++
    if (state.connectFailure) throw new Error("Error invoking remote method 'desktopRemote:connect': Error: desktop_ssh_target_unreachable")
    state.connected = true
  },
  async disconnect() { state.connected = false; state.reconnecting = false; state.unreadRemote = false },
  async forget() {},
  async catalog() {
    state.catalogCalls++
    await holdVisibilityRead('catalog')
    return fixtureCatalog()
  },
  async workbench(id, request) {
    state.workbenchCalls.push({ id, request })
    if (id !== 'fixture-connection' || request.cwd !== '/fixture/project-a' || request.surface !== 'workspace') throw new Error('Wrong remote workspace authority')
    if (request.method === 'workspaceList') return { entries: [{ name: 'notes.txt', path: 'notes.txt', kind: 'file', mtimeMs: 1 }], truncated: false }
    if (request.method === 'workspaceRead') return { name: 'notes.txt', path: 'notes.txt', content: 'original remote file', size: 20, mtimeMs: 1, revision: 'structure-rev', language: 'plaintext' }
    throw new Error('Unexpected remote workspace operation: ' + request.method)
  },
  async setViewedSession(id, context) { state.viewedSessionCalls.push({ id, context }) },
  async providerControls(id, context) {
    state.providerControlsCalls.push({ id, context: contextFor({ context }) })
    if (state.holdProviderControls) await new Promise(resolve => state.providerControlWaiters.push(resolve))
    const match = catalog.providers.find(provider => provider.id === context.providerId && (provider.agentProfileId ?? '') === (context.agentProfileId ?? ''))
    if (!match || state.providerControlsFailure === 'throw') throw new Error('fixture provider controls unavailable')
    return structuredClone(state.providerControlsFailure === 'unavailable' ? { id: match.id, label: match.label, available: false } : { ...match, observedAt: state.providerControlsObservedAt })
  },
  async commands(id, context) {
    state.commandCalls.push({ id, context })
    if (state.holdCommands) await new Promise(resolve => { window.releaseCommands = resolve })
    if (state.commandFailure) throw new Error('fixture host commands unavailable')
    return { commands: [{ name: 'skill:host-only', description: 'Skill from the remote host' }] }
  },
  async workspaceChoices(id, request) {
    state.workspaceChoiceCalls.push({ id, request })
    const main = { kind: 'local', name: 'refs/heads/main', head: 'a'.repeat(40) }
    return { status: 'available', data: {
      repositoryId: 'b'.repeat(64), root: request.cwd, revision: 'c'.repeat(64), branch: 'main', head: main.head,
      dirty: false, writeBlocker: null, commonDirBusy: false, observedAt: 1, defaultBase: main,
      page: request.kind === 'branches'
        ? { kind: 'branches', items: [{ ...main, worktreeIds: [] }] }
        : { kind: 'worktrees', items: [] },
      nextCursor: null, limited: false
    } }
  },
  async validateWorkspaceBranch(id, request) {
    state.workspaceBranchCalls.push({ id, request })
    return { status: 'available', data: { name: request.name } }
  },
  async projectAction(id, cwd, action) {
    state.projectActions.push({ id, cwd, action })
    const project = catalog.projects.find(item => item.path === cwd)
    if (action.kind === 'rename') {
      if (project) project.label = action.name
      else catalog.projects.push({ path: cwd, label: action.name })
      return true
    }
    if (action.kind === 'pin') {
      if (project) project.pinnedAt = action.pinned ? Date.now() : undefined
      else catalog.projects.push({ path: cwd, label: cwd.split('/').pop() || cwd, ...(action.pinned ? { pinnedAt: Date.now() } : {}) })
      return true
    }
    catalog.projects = catalog.projects.filter(item => item.path !== cwd)
    catalog.removedProjectPaths = [...new Set([...(catalog.removedProjectPaths ?? []), cwd])]
    return true
  },
  async sessionAction(id, context, action) {
    state.sessionActions.push({ id, context, action })
    const session = catalog.sessions.find(item => item.externalSessionId === context.externalSessionId && item.cwd === context.cwd && item.providerId === context.providerId)
    if (!session) throw new Error('remote session mismatch')
    if (action.kind === 'rename') session.label = action.title
    if (action.kind === 'pin') session.pinnedAt = action.pinned ? Date.now() : undefined
    if (action.kind === 'archive') session.archivedAt = action.archived ? Date.now() : undefined
    return true
  },
  async forkSession(id, request) {
    state.forks.push({ id, request })
    catalog.sessions.push({ sessionId: 'forked-native', externalSessionId: 'forked-native', providerId: request.providerId, cwd: request.cwd, label: 'Forked session', ts: Date.now() })
    return { externalSessionId: 'forked-native' }
  },
  async deleteSession(id, request) {
    state.deletions.push({ id, request })
    if (state.deleteFailure) throw new Error('fixture deletion failed')
    const index = catalog.sessions.findIndex(item => item.externalSessionId === request.externalSessionId && item.archivedAt)
    if (index < 0 || request.confirmed !== true) throw new Error('not archived or confirmed')
    catalog.sessions.splice(index, 1)
    return { ok: true, deleted: [], failed: [] }
  },
  async directories(id, path = '/fixture/home', cursor = 0, snapshot) {
    state.directoryReads.push({ id, path, cursor, snapshot })
    if (!['/fixture/home', '/fixture/home/custom', '/fixture/home/empty'].includes(path)) throw new Error('directory_unavailable')
    const directories = path === '/fixture/home' ? [{ path: '/fixture/home/custom', label: 'custom' }, { path: '/fixture/home/empty', label: 'empty' }, { path: '/fixture/home/other', label: 'other' }] : []
    const end = Math.min(cursor + 2, directories.length)
    return { current: { path, label: path.split('/').pop() }, parent: { path: '/fixture/home', label: 'home' }, directories: directories.slice(cursor, end), cursor: end, total: directories.length, hasMore: end < directories.length, snapshot: 'a'.repeat(64) }
  },
  async selectDirectory(id, path) {
    state.directorySelectCalls.push({ id, path })
    if (state.selectDirectoryFailure) throw new Error('fixture directory grant not confirmed')
    if (state.holdDirectorySelection) await new Promise(resolve => { window.releaseDirectorySelection = resolve })
    const project = { path, label: path.split('/').pop() }
    state.directoryGrants.push(project)
    if (!catalog.projects.some(item => item.path === path)) catalog.projects.push(project)
    return project
  },
  async history(_id, context) {
    state.historyCalls.push(contextFor({ context }))
    if (context.externalSessionId === state.failHistoryFor) throw new Error('fixture remote history unavailable')
    if (context.externalSessionId === 'old-native') state.unreadRemote = false
    if (state.holdHistory) await new Promise(resolve => { window.releaseHistory = resolve })
    if (state.openingWithoutArchive) return { turns: [], hasOlder: false, source: 'trace_archive', status: 'unavailable', reason: 'trace_archive_unavailable' }
    if (${openingOnly || measureOpening || structureOnly}) return { turns: [{ runId: 'opening-history', userText: 'Long remote history', done: true, items: [
      { id: 'opening-answer', runId: 'opening-history', ts: '2026-10-19T12:00:00.000Z', kind: 'model', stage: 'text', text: Array.from({ length: 80 }, (_, i) => 'Remote history paragraph ' + i).join('\\n\\n') }
    ] }], hasOlder: false, source: 'trace_archive', status: 'available' }
    // A run typed on the host's own UI becomes history once it leaves the live set.
    if (state.hostRunArchived && context.externalSessionId === 'old-native') return { turns: [{ ...activeRun('run-hostui-1', 'old-native', 'host ui continue'), done: true }], hasOlder: false, source: 'trace_archive', status: 'available' }
    const turns = ${composerHistoryOnly} && context.externalSessionId === 'old-native'
      ? state.historyPrompts.map((userText, index) => ({ runId: 'history-' + index, userText, items: [], done: true }))
      : state.firstIntentCleared && context.externalSessionId === 'native-session'
      ? [{ runId: firstScryRun, userText: 'archived terminal turn', items: [], done: true }]
      : ${lifecycleOnly} && context.externalSessionId === 'old-native'
        ? [{ runId: 'old-run', providerTurnId: 'old-provider-turn', forkTurnId: 'old-fork-turn', userText: 'Fork boundary', items: [], done: true }] : []
    return { turns, hasOlder: false, source: 'trace_archive', status: 'available' }
  },
  async trace(_id, context, runId) {
    state.traceCalls.push({ context: contextFor({ context }), runId })
    if (context.cwd !== (state.workspaceExecutionCwd ?? '/fixture/project-a')) throw new Error('fixture trace context mismatch: ' + context.cwd)
    if (runId === firstScryRun && state.firstIntentCleared) throw new Error('terminal trace unavailable')
    if (runId === firstScryRun) return activeRun(firstScryRun, 'native-session', 'first remote run', question)
    if (runId === secondScryRun) return state.hideSecondTrace ? null : activeRun(secondScryRun, 'native-session', 'second remote run', undefined, true)
    if (runId === 'run-hostui-1') {
      if (state.holdOpeningTrace) await new Promise(resolve => { window.releaseOpeningTrace = resolve })
      return activeRun('run-hostui-1', 'old-native', 'host ui continue')
    }
    return null
  },
  async intents() {
    state.intentsCalls++
    return structuredClone(state.intent ? [state.intent] : [])
  },
  async submit(_id, input) {
    state.submitInputs.push(input)
    // D1: a submit while this session is busy is the host's queue entry, and the device reads it
    // back from the host instead of keeping a list of its own.
    if (state.runState !== 'idle') {
      state.queueRows = [{ runId: 'run-queued-' + state.submitInputs.length, lifecycle: 'queued', queuePosition: 1,
        intentSeq: state.submitInputs.length, queueHeld: false, promptPreview: input.prompt }]
      window.publishFixtureRemoteUpdate({ runs: true })
    }
    state.workspaceExecutionCwd = input.workspace ? '/fixture/project-a-worktrees/alternate' : null
    if (state.autoResetOnSubmit) state.runState = 'dispatched'
    if (state.holdSubmit) await new Promise(resolve => { window.releaseSubmit = resolve })
    const first = state.submitInputs.length === 1
    state.intent = { intentId: first ? 'intent-first' : 'intent-second', connectionId: connection.id, context: contextFor(input), createdAt: state.submitInputs.length, status: 'recorded', runId: first ? firstLedger : secondLedger }
    return structuredClone(state.intent)
  },
  async intentStatus() { return structuredClone(state.intent) },
  async resolveIntent(id, intentId) {
    state.resolveIntentCalls.push({ id, intentId })
    if (intentId !== 'unknown-original-id') throw new Error('fixture recovery used a replacement id')
    if (state.resolveFailure === 'generic') throw new Error('fixture recovery transport failed')
    if (${negativeUnknownReceiptControl}) throw new Error('desktop_remote_unknown_op')
    state.intent = { intentId, connectionId: connection.id, context: { cwd: '/fixture/project-b', providerId: 'qoder', externalSessionId: 'other-native' }, createdAt: 1, status: 'recorded', runId: 'received-active-run' }
    return structuredClone(state.intent)
  },
  async runStatus(_id, runId) {
    state.runStatusCalls++
    if (runId === 'received-active-run') return { state: 'dispatched', detail: 'fixture received active task' }
    if (state.holdRunStatus) await new Promise(resolve => { window.releaseRunStatus = resolve })
    if (state.runStatusFailure) throw new Error('desktop_remote_output_capture_queue_full')
    if (state.runState === 'failed' && runId === firstLedger) {
      state.firstIntentCleared = true; state.intent = null
      return { state: 'failed', scryRunId: firstScryRun, externalSessionId: 'native-session' }
    }
    if (state.runState !== 'dispatched' || !state.exposeTrace) {
      if (state.runState === 'settled' || state.runState === 'failed') state.intent = null
      return { state: state.runState }
    }
    if (state.intent && !state.intent.context.externalSessionId) {
      state.intent.context.externalSessionId = 'native-session'
      if (state.workspaceExecutionCwd) {
        state.intent.context.cwd = state.workspaceExecutionCwd
        if (!catalog.projects.some(project => project.path === state.workspaceExecutionCwd)) catalog.projects.push({ path: state.workspaceExecutionCwd, label: 'alternate' })
      }
      if (!catalog.sessions.some(session => session.externalSessionId === 'native-session')) catalog.sessions.push({
        sessionId: 'native-session', externalSessionId: 'native-session', ...state.intent.context, label: 'Adopted remote session', ts: Date.now()
      })
    }
    if (runId === firstLedger) return { state: 'dispatched', scryRunId: firstScryRun, externalSessionId: 'native-session', detail: 'fixture dispatched' }
    return { state: 'dispatched', scryRunId: secondScryRun, externalSessionId: 'native-session', ...(state.workspaceExecutionCwd ? { cwd: state.workspaceExecutionCwd } : {}), detail: 'fixture background work' }
  },
  // Host-UI run on old-native: present only while the catalog marks it active.
  async queue(_id, context) {
    state.queueCalls.push(context)
    // D1: the device reads the host's queue; the fixture's host holds one queued entry.
    return { rows: state.queueRows.map(row => ({ ...row, sessionKey: context.externalSessionId })) }
  },
  async liveRun(_id, context) {
    state.liveRunCalls++
    if (state.holdOpeningLive) {
      await new Promise(resolve => { window.releaseOpeningLive = resolve })
    }
    if (state.nativeSessionRunning && context.externalSessionId === 'native-session') return { runId: 'run-native-1', origin: 'mac', state: 'running', scryRunId: 'run-native-1' }
    return state.sessionActive && context.externalSessionId === 'old-native' ? { runId: 'run-hostui-1', origin: 'mac', state: 'running', scryRunId: 'run-hostui-1' } : null
  },
  async stop(_id, runId) { state.stopCalls.push(runId) },
  async answer(_id, runId, response) {
    state.answerCalls.push({ runId, response })
    throw new Error('remote answer rejected')
  },
  async files(id, context, path = '', cursor) {
    state.fileLists.push({ id, context, path, cursor })
    const entry = (name, kind, parent = '') => ({ name, kind, path: parent ? parent + '/' + name : name, mtimeMs: 1 })
    return path === 'src'
      ? { entries: [entry('nested.txt', 'file', 'src')], truncated: false }
      : cursor ? { entries: [entry('image.png', 'file'), entry('small.md', 'file')], truncated: false }
      : { entries: [entry('src', 'directory'), entry('README.md', 'file')], truncated: true, nextCursor: 'remote-next' }
  },
  async file(id, context, path, offset = 0, snapshot) {
    state.fileReads.push({ id, context, path, offset, snapshot })
    if (path === 'image.png') throw new Error('SCRY_FILE_PREVIEW_UNSUPPORTED')
    if (path === 'small.md') return { name: path, path, content: '# Remote markdown', offset: 0, nextOffset: 17, totalBytes: 17, hasMore: false, snapshot: 'small-snapshot', language: 'markdown' }
    return { name: path.split('/').pop(), path, content: offset ? 'second remote page' : 'first remote page',
      offset, nextOffset: offset ? 34 : 17, totalBytes: 34, hasMore: !offset, snapshot: 'remote-snapshot', language: 'text' }
  }
}
`
}
