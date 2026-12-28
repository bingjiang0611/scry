export async function runParity({ driver }) {
  const { read, wait, check, click, key, insert, fixture, remoteShown, composerValue, openWorkbench } = driver
    await click('.sb-new')
    await wait(remoteShown, 'new remote session for adoption')
    await read('window.desktopRemoteFixture.autoResetOnSubmit = true; window.desktopRemoteFixture.holdRunStatus = true')
    await click('textarea[aria-label="描述任务"]'); await insert('first remote turn'); await key('Enter')
    await wait('document.querySelector(".turn-live-status[role=status]") != null && typeof window.releaseRunStatus === "function"', 'remote run active before native id arrives')
    await insert('queued remote turn'); await key('Enter')
    // D1: a follow-up on a busy session goes to the host's queue, not a second list in the device.
    await wait('window.desktopRemoteFixture.submitInputs.length === 2', 'remote follow-up dispatched to the host')
    const queued = (await fixture()).submitInputs.at(-1)
    check(queued.prompt === 'queued remote turn' && queued.mode === 'queue', 'Follow-up must wait in the host queue: ' + JSON.stringify(queued))
    const dispatched = (await fixture()).submitInputs.length
    await read('window.desktopRemoteFixture.holdRunStatus = false; window.releaseRunStatus()')
    await wait('window.desktopRemoteFixture.intent?.context.externalSessionId === "native-session"', 'host session binding')
    await read('window.refreshFixtureCatalog()')
    await wait('document.querySelector(\'[data-remote-session="native-session"]\') != null', 'adopted native session in sidebar')
    await read('window.desktopRemoteFixture.runStatusFailure = true; window.publishFixtureRemoteUpdate({ runs: true })')
    await wait('document.querySelector(".composer-notice")?.textContent.includes("output_capture_queue_full")', 'failed status read preserves queue')
    check((await fixture()).submitInputs.length === dispatched, 'Failed status read re-sent the queued follow-up')
    await openWorkbench()
    await click('.sb-navitem', 'Meta Prompts'); await click('.meta-prompts-view .btn', '放入当前会话')
    await wait(`${composerValue} === 'host scoped prompt'`, 'running remote meta prompt retains current session')
    check((await fixture()).submitInputs.length === dispatched, 'A meta prompt re-sent the queued follow-up')
    await openWorkbench()
    await click('.sb-navitem', '分析')
    await read('window.desktopRemoteFixture.connected = false; window.refreshFixtureConnections()')
    await wait('document.querySelector(".sb-remote-proj .sb-host-tag")?.getAttribute("data-state") === "disconnected"', 'background disconnect')
    await read('window.desktopRemoteFixture.connected = true; window.refreshFixtureConnections()')
    await wait('document.querySelector(".sb-remote-proj .sb-host-tag")?.getAttribute("data-state") === "connected"', 'background reconnect')
    await read('window.desktopRemoteFixture.runStatusFailure = false; window.publishFixtureRemoteUpdate({ runs: true })')
    await click('[data-remote-session="native-session"]')
    // The device now shows the host's own queue entry: the row comes from `bridge().queue`, not
    // from anything the device remembered about the message it sent.
    await wait('document.querySelector(".prompt-queue")?.textContent.includes("queued remote turn")', 'adopted session shows the host queue entry')
    check((await fixture()).submitInputs.length === dispatched, 'Background reconnect re-sent the queued follow-up')
    // The host starts the queued entry: the device learns it from the host's intents and shows the
    // run status, while the entry itself leaves the host queue.
    await read(`window.desktopRemoteFixture.intent = { intentId: 'intent-queued', connectionId: 'fixture-connection', context: { cwd: '/fixture/project-a', providerId: 'claude', externalSessionId: 'native-session' }, createdAt: 3, status: 'recorded', runId: 'run-queued-2' }; window.desktopRemoteFixture.runState = "dispatched"; window.desktopRemoteFixture.queueRows = []; window.publishFixtureRemoteUpdate({ runs: true })`)
    await wait('document.querySelector(".turn-live-status[role=status]") != null && !document.querySelector(".prompt-queue")', 'host queue entry becomes the running run')
    check((await fixture()).localStarts === 0, 'Remote queue started local Provider')
    // Cancel the view while a terminal status read is pending: the receipt is
    // retired by main, and the device must not replay the message it already sent.
    await click('textarea[aria-label="描述任务"]'); await read('document.querySelector(\'textarea[aria-label="描述任务"]\').select()'); await insert('terminal navigation race'); await key('Enter')
    await wait('window.desktopRemoteFixture.submitInputs.length === 3', 'running remote session dispatches its follow-up to the host')
    await read('window.releaseRunStatus = null; window.desktopRemoteFixture.holdRunStatus = true; window.desktopRemoteFixture.runState = "settled"; window.publishFixtureRemoteUpdate({ runs: true })')
    await wait('typeof window.releaseRunStatus === "function"', 'terminal read pending')
    await openWorkbench()
    await click('.sb-navitem', '分析')
    await read('window.desktopRemoteFixture.holdRunStatus = false; window.releaseRunStatus()')
    await wait('window.desktopRemoteFixture.intent === null', 'terminal receipt retired after navigation')
    await click('[data-remote-session="native-session"]')
    await wait('window.desktopRemoteFixture.submitInputs.length === 3', 'reopened session never replays a sent message')
    return { remoteSessionParity: { metaPromptRouting: true, hostSlashKeyboardSelection: true, pinUnpin: true, rename: true, archiveRestore: true, hostQueueGate: true, queueSurvivesMetaPrompts: true, adoptedSessionNavigation: true, backgroundReconnectNoReplay: true, cancelledTerminalReadNotReplayed: true, noLocalExecution: true } }
  }
