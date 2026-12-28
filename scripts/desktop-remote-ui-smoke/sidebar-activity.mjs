export async function runSidebarActivity({ driver, options }) {
  const { read, wait, check, click, key, insert, capture, fixture, remoteShown, send, openWorkbench, openSearch } = driver
  // The outer fixture owns the debugger; positive animation checks own their media precondition.
  await send('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-reduced-motion', value: 'no-preference' }, { name: 'forced-colors', value: 'none' }
  ] })
  await wait("!matchMedia('(prefers-reduced-motion: reduce)').matches && !matchMedia('(forced-colors: active)').matches")
  // 连接管理已搬到「机器」整页视图，前面的流程不会留下打开的设置对话框，
  // 并且新建会话要把光标交给新会话的输入框，不能掉到 body 上或留在已被替换的按钮上。
  check(!(await read('document.querySelector(".settings-modal")')), 'Settings dialog stayed open after the machines page flow')
  // 新建会话把光标交给新会话的输入框；机器页往返后焦点不能落到 body，也不能留在已被替换的按钮上。
  await wait('document.activeElement === document.querySelector(\'textarea[aria-label="描述任务"]\')', 'Machines page round trip did not leave the caret in the new chat composer')
  await click('textarea[aria-label="描述任务"]'); await read('document.querySelector(\'textarea[aria-label="描述任务"]\').select()'); await key('Backspace')
  const projectOrder = () => read('Array.from(document.querySelectorAll(".sb-proj .pname"), node => node.textContent)')
  check(JSON.stringify(await projectOrder()) === JSON.stringify(['Pinned local', 'Recent local', 'Project A', 'Older local', 'Project B']), 'Remote project was appended instead of sorted by recent activity')
  check(!(await read('document.querySelector(".sb-remote-proj .sb-sess.running, .sb-remote-proj .sb-row-marker")')), 'Idle remote session appeared active')
  if (options.scenario === 'activity') {
    // Host-side activity changes while the user stays in the local composer.
    await read('window.desktopRemoteFixture.sessionActive = true; window.desktopRemoteFixture.sessionTs = 1700000002000; window.publishFixtureRemoteUpdate({ catalog: true, runs: true })')
    await wait('document.querySelector(".sb-remote-proj .sb-sess.running .sb-running") != null && document.querySelector(".sb-remote-proj .sb-sess-row[data-run-state=running]") != null', 'background remote session shows its live state')
    check(JSON.stringify(await projectOrder()) === JSON.stringify(['Pinned local', 'Project A', 'Recent local', 'Older local', 'Project B']), 'Remote activity did not move its project up while preserving local pins')
    check(!await read('document.querySelector(".sb-remote-proj .sb-row-marker, .sb-remote-proj .sb-run-orb")'), 'Remote session rows must not render gutter icons')
    // A run blocked on a question is active but not progressing: the row must say so
    // and stop spinning, otherwise the status contradicts the open question panel.
    await read('window.desktopRemoteFixture.sessionPendingQuestions = 2; window.publishFixtureRemoteUpdate({ catalog: true, runs: true })')
    await wait('document.querySelector(".sb-remote-proj .sb-sess.waiting .sb-running")?.getAttribute("aria-label") === "需回答 2 个问题"', 'remote session blocked on questions shows the waiting-answer status')
    check(!await read('document.querySelector(".sb-remote-proj .sb-row-marker, .sb-remote-proj .sb-run-orb")'), 'Blocked remote run kept a gutter icon')
    await read('window.desktopRemoteFixture.sessionPendingQuestions = 0; window.publishFixtureRemoteUpdate({ catalog: true, runs: true })')
    await wait('document.querySelector(".sb-remote-proj .sb-sess.waiting") == null', 'Answered remote run stayed in the waiting state')
    await capture('remote-sidebar-running')
    await click('.sb-activity-toggle')
    await wait('document.querySelector(".sb-activity [data-remote-session=old-native]") != null', 'live remote session appears in activity tab')
    check(await read('document.querySelectorAll(".sb-activity [data-remote-session=old-native]").length === 1'), 'Activity duplicated a remote session')
    check(await read('document.querySelector(".sb-activity [data-activity-group=working] .sb-host-tag")?.textContent === "Fixture desktop"'), 'Activity lost the owning host')
    check(await read('document.querySelector(".sb-activity-heading[data-activity-group=working] .sb-activity-heading-icon .sb-run-orb") != null'), 'Activity working heading lost its running orb')
    check(!await read('document.querySelector(".sb-activity .sb-proj-head")'), 'Activity inserted project headers into the flat session list')
    await openSearch()
    await click('.sb-search input'); await insert('Fixture desktop')
    await wait('document.querySelector(".sb-activity [data-remote-session=old-native]") != null', 'activity searches remote host labels')
    await read('document.querySelector(".sb-search input").select()'); await key('Backspace')
    await click('.sb-activity [data-remote-session="old-native"]')
    await wait(remoteShown, 'activity selection opens the owning remote session')
    check((await fixture()).localStarts === 0 && (await fixture()).submitInputs.length === 0, 'Activity selection executed a turn')
    // The run was started on the host UI: no receipt here, yet the open session follows it.
    await wait('document.querySelector(".chat-transcript")?.textContent.includes("host ui continue")', 'host-started run streams into the opened remote session')
    check((await fixture()).intentsCalls > 0 && (await fixture()).liveRunCalls > 0, 'Foreign run was not discovered through the host live set')
    await capture('remote-activity-tab')
    await read('window.desktopRemoteFixture.catalogFailure = true; window.publishFixtureRemoteUpdate({ catalog: true })')
    await wait('!document.querySelector(".sb-activity [data-remote-session=old-native]")', 'failed catalog removes cached live activity')
    await click('.sb-activity-toggle')
    await wait('document.querySelector(".sb-remote-proj .sb-host-tag")?.dataset.state === "unknown"', 'failed catalog read invalidates live activity')
    check(!(await read('document.querySelector(".sb-remote-proj .sb-sess.running")')), 'Stale catalog still claimed a running remote session')
    check(await read('document.querySelector(".sb-remote-proj [data-remote-session=old-native]") != null'), 'Catalog failure discarded remote history')
    const historyReads = (await fixture()).historyCalls.length
    await read('window.desktopRemoteFixture.catalogFailure = false; window.desktopRemoteFixture.sessionActive = false; window.desktopRemoteFixture.hostRunArchived = true; window.publishFixtureRemoteUpdate({ catalog: true, runs: true, history: true })')
    await wait('document.querySelector(".sb-remote-proj .sb-host-tag")?.dataset.state === "connected"', 'catalog projection recovers')
    await wait(`window.desktopRemoteFixture.historyCalls.length > ${historyReads} && document.querySelector(".chat-transcript")?.textContent.includes("host ui continue")`, 'ended host run is re-read as history')
    check(!(await read('document.querySelector(".sb-remote-proj .sb-sess.running, .sb-remote-proj .sb-row-marker")')), 'Settled background session retained its running state or a gutter icon')
    await click('.sb-activity-toggle')
    check(!await read('document.querySelector(".sb-activity [data-remote-session]")'), 'Idle remote history was guessed to be completed')
    await openWorkbench()
    await click('.sb-navitem', '分析')
    await read('window.desktopRemoteFixture.connected = false; window.refreshFixtureConnections()')
    await wait('!document.querySelector(".sb-activity [data-remote-session]")', 'disconnected activity is not live')
    await read('window.desktopRemoteFixture.sessionLastRunId = "finished-offline"; window.desktopRemoteFixture.sessionLastRunOutcome = "completed"; window.desktopRemoteFixture.connected = true; window.refreshFixtureConnections()')
    await wait('document.querySelector("[data-activity-group=updates] [data-remote-session=old-native] .sb-unread") != null', 'reconnect restores completed remote session in review with unread result')
    await click('[data-activity-group=updates] [data-remote-session=old-native]')
    await wait(remoteShown, 'unread completed Activity opens remote session')
    await wait('!document.querySelector("[data-remote-session=old-native] .sb-unread")', 'viewed focused remote result clears unread')
    await wait('document.querySelector("[data-activity-group=completed] [data-remote-session=old-native]") != null', 'read completed remote result settles into completed')
    const viewedSyncCalls = (await fixture()).viewedSessionCalls.length
    await read('window.desktopRemoteFixture.connected = false; window.refreshFixtureConnections()')
    await wait(`window.desktopRemoteFixture.viewedSessionCalls.length > ${viewedSyncCalls} && window.desktopRemoteFixture.viewedSessionCalls.at(-1).context === null`, 'disconnect clears the viewed session projection')
    await read('window.desktopRemoteFixture.connected = true; window.refreshFixtureConnections()')
    await wait('window.desktopRemoteFixture.viewedSessionCalls.at(-1).context?.externalSessionId === "old-native"', 'reconnect resynchronizes the focused remote session')
    await read('window.refreshFixtureCatalog()')
    check(!await read('document.querySelector("[data-remote-session=old-native] .sb-unread")'), 'Repeated catalog marked an already-read result')
    await click('.sb-activity-toggle')
  }
  const projectAHead = '.sb-remote-proj .sb-proj-row:has(.sb-proj-head[aria-label="Project A · Fixture desktop · /fixture/project-a"]) .sb-proj-toggle'
  await click(projectAHead)
  await wait(`document.querySelector(${JSON.stringify(projectAHead)}).getAttribute('aria-expanded') === 'false'`, 'remote project collapsed')
  await openSearch()
  await click('.sb-search input'); await insert('Project B')
  await wait('document.querySelectorAll(".sb-remote-proj").length === 1 && document.querySelector(".sb-remote-proj .pname")?.textContent === "Project B"', 'remote project filtered out')
  await read('document.querySelector(".sb-search input").select()'); await key('Backspace')
  await wait(`document.querySelector(${JSON.stringify(projectAHead)}) != null`, 'remote project restored after search')
  check(await read(`document.querySelector(${JSON.stringify(projectAHead)}).getAttribute('aria-expanded') === 'false'`), 'Search reset remote project collapse state')
  await click(projectAHead)
  // Seed only that history precondition here; activity still proves the actual lifecycle.
  const independentHistory = ['workbench', 'runtime', 'hosts'].includes(options.scenario)
  if (independentHistory) await read('window.desktopRemoteFixture.hostRunArchived = true')
  await click('[data-remote-session="old-native"]')
  await wait(remoteShown, 'remote history selected for workspace checks')
  if (independentHistory) await wait('document.querySelector(".chat-transcript")?.textContent.includes("host ui continue")', 'independent scenario starts from archived host run')
}
