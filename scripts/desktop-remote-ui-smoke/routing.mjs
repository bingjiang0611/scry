export async function runRouting({ driver, localBefore }) {
  const { read, wait, check, click, key, insert, capture, fixture, bodyText, remoteShown, sendDisabled, composerValue } = driver
  const beforeNewProject = await read('document.querySelector(".execution-location.is-remote").closest(".tb-thread").getAttribute("title")')
  check(beforeNewProject === '/fixture/project-a', 'Remote project changed before New conversation: ' + beforeNewProject)
  await click('.sb-new')
  await wait('!document.querySelector(".clibtn").disabled && !document.body.textContent.includes("second remote run") && document.querySelector(".model-effort-model")?.textContent === "claude / Alpha Remembered" && document.querySelector(".permission-mode-trigger .rc-value")?.textContent === "Full access · Fixture desktop"', 'new draft restores remote model and permission')
  check(await read(remoteShown), 'New conversation left the remote machine')
  const newConversationLocation = await read('document.querySelector(".location-button").getAttribute("aria-label")')
  check(newConversationLocation === '执行位置：Fixture desktop / /fixture/project-a', 'New conversation changed the project: ' + newConversationLocation)
  // Opening on a remote draft must focus the checked machine, not the first
  // enabled (local) machine and silently replace the project's column.
  await click('.location-button')
  await wait('document.querySelector(".location-menu") != null', 'remote draft picker reopened')
  await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  check(await read('document.activeElement?.matches(".location-machine[aria-selected=true]") && document.activeElement.dataset.machineId === "fixture-connection"'), 'Remote picker initial focus moved to local machine')
  check(await read('document.querySelector(".location-custom-directory") != null'), 'Remote picker initial focus replaced remote projects with local folders')
  await key('Escape')
  const afterNew = await fixture()
  check(afterNew.localNewSessions === localBefore, 'Remote new conversation called local newSession')
  check(afterNew.stopCalls.length === 1, 'Context switch stopped the previous remote run')
  check(afterNew.backgroundStopCalls === 0, 'Remote background task reached stopBackgroundTask after context switch')

  await click('.clibtn')
  await wait('document.querySelector(\'.climenu [data-agent-id="qoder"]\') != null', 'remote Provider menu')
  check(!(await bodyText()).includes('添加 Pi Agent'), 'Remote Provider menu offered local Pi management')
  await click('.climenu [data-agent-id="qoder"]')
  await wait('document.querySelector(".model-effort-model")?.textContent === "qoder / Beta Default" && document.querySelector(".permission-mode-trigger .rc-value")?.textContent === "Default · Fixture desktop"', 'provider control reset')
  await click('.sb-new')
  await wait('!document.querySelector(".clibtn").disabled && document.querySelector(".clibtn").textContent.includes("Beta") && document.querySelector(".model-effort-model")?.textContent === "qoder / Beta Default"', 'new session remembers the remote Provider as well as its model')
  await wait(`window.desktopRemoteFixture.intentsCalls > ${afterNew.intentsCalls}`, 'next-context poll')
  check(!(await bodyText()).includes('second remote run'), 'A later poll restored the old transcript')
  await click('.clibtn')
  await wait('document.querySelector(\'.climenu [data-agent-id="claude:alternate"]\') != null', 'alternate profile option')
  await click('.climenu [data-agent-id="claude:alternate"]')
  await wait('document.querySelector(".model-effort-model")?.textContent === "Alternate model"', 'same-provider alternate profile')
  await read('window.desktopRemoteFixture.oldWorktreeHost = true; window.refreshFixtureCatalog()')
  await wait('document.querySelector("button[data-workspace-menu=workspace]") == null', 'older host hides managed Worktree controls')
  await read('window.desktopRemoteFixture.oldWorktreeHost = false; window.refreshFixtureCatalog()')
  await wait('document.querySelector("button[data-workspace-menu=workspace]") != null', 'capable host restores managed Worktree controls')
  await click('button[data-workspace-menu="workspace"]')
  await wait('document.querySelector(".workspace-picker") != null && window.desktopRemoteFixture.workspaceChoiceCalls.length > 0', 'remote managed Worktree picker')
  await click('.workspace-mode-choice', '新建 worktree')
  await wait('document.querySelector("button[data-workspace-menu=workspace]")?.textContent.includes("新建 worktree") && window.desktopRemoteFixture.workspaceBranchCalls.length > 0', 'remote Worktree selection validated by host')
  await click('textarea[aria-label="描述任务"]')
  await insert('alternate profile prompt')
  await key('Enter')
  await wait('window.desktopRemoteFixture.submitInputs.length === 3', 'alternate profile submit')
  await wait('window.desktopRemoteFixture.traceCalls.at(-1)?.context.cwd === "/fixture/project-a-worktrees/alternate"', 'managed Worktree trace uses effective host cwd')
  await wait('document.querySelector(".execution-location.is-remote")?.closest(".tb-thread")?.getAttribute("title") === "/fixture/project-a-worktrees/alternate"', 'managed Worktree execution location adopted')
  const finalState = await fixture()
  check(finalState.submitInputs[2].context.providerId === 'claude' && finalState.submitInputs[2].context.agentProfileId === 'alternate', 'Same-provider profile selection routed to the wrong runtime')
  check(finalState.submitInputs[2].workspace?.intent.kind === 'newWorktree' && !('path' in finalState.submitInputs[2].workspace), 'Remote Worktree submit did not preserve a host-validated selection-only contract')
  check(!finalState.submitInputs[0].workspace && !finalState.submitInputs[1].workspace, 'Remote Worktree selection leaked into earlier or queued sends')

  // Transport state changes are fixture events, not programmatic UI clicks.
  await read('window.desktopRemoteFixture.connected = false; window.desktopRemoteFixture.intent = null')
  await wait('document.querySelector(".execution-location.is-remote")?.dataset.state === "disconnected"', 'SSH exit reflected in topbar')
  await wait('document.querySelector(".composer-notice")?.textContent.includes("Fixture desktop 未连接")', 'offline notice without a draft')
  await click('textarea[aria-label="描述任务"]'); await insert('unsent offline draft'); await key('Enter')
  check((await fixture()).submitInputs.length === 3 && (await fixture()).localStarts === 0, 'Offline remote draft reached a Provider')
  check(await read(sendDisabled), 'Offline remote send is enabled')
  await read('window.desktopRemoteFixture.listFailure = true')
  await wait('document.querySelector(".execution-location.is-remote")?.dataset.state === "unknown"', 'read failure is not an empty or connected list')
  check(await read('document.querySelector(".composer-notice").textContent.includes("无法确认 Fixture desktop 的连接状态")'), 'Read failure was not explained')
  check(await read('document.querySelector(".sb-remote-proj")?.textContent.includes("Fixture desktop")'), 'Read failure forgot saved host')
  check(!(await read('document.querySelector(".sb-hosts")')), 'Legacy hosts navigation returned after failed read')
  await read('window.desktopRemoteFixture.listFailure = false')
  await wait('document.querySelector(".execution-location.is-remote")?.dataset.state === "disconnected"', 'read recovery')
  await click('.composer-notice button')
  await wait(`!${sendDisabled}`, 'explicit reconnect')
  check(await read(`${composerValue} === "unsent offline draft"`), 'Reconnect discarded the draft')
  check((await fixture()).submitInputs.length === 3, 'Reconnect automatically resubmitted a draft')
  check(!(await read('document.querySelector(".composer-notice")?.textContent.includes("等待远端派发")')), 'Dispatch notice outlived the finished remote intent')
  // A and B differ only at the end. Both must be readable before the row actions appear.
  const projectRows = await read(`['a', 'b'].map(id => {
    const row = document.querySelector('.sb-remote-proj[data-connection-id="fixture-connection"] .sb-proj-head[aria-label$="/fixture/project-' + id + '"]')
    const name = row.querySelector('.pname')
    const box = name.getBoundingClientRect()
    const host = row.querySelector('.sb-host-tag').getBoundingClientRect()
    return { clientWidth: name.clientWidth, scrollWidth: name.scrollWidth, label: name.textContent, visible: name.checkVisibility(),
      right: box.right, hostLeft: host.left, hostWidth: host.width, x: box.left + 8, y: box.top + box.height / 2 }
  })`)
  for (const [index, name] of projectRows.entries()) {
    check(name.visible && name.label === ['Project A', 'Project B'][index] && name.scrollWidth <= name.clientWidth && name.right <= name.hostLeft,
      'Remote project name truncated before the host tag: ' + JSON.stringify(name))
    check(name.hostWidth >= 56, 'Remote host tag lost readable width after reconnect')
  }
  await capture('remote-workspace')
  await driver.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: projectRows[0].x, y: projectRows[0].y })
  const hovered = '.sb-remote-proj .sb-proj-row:hover'
  await wait(`document.querySelector('${hovered} .pname:hover')?.textContent === 'Project A' &&
    getComputedStyle(document.querySelector('${hovered} .sb-proj-acts')).opacity === '1'`, 'remote project actions appear on hover')
  await wait(`(() => {
    const row = document.querySelector('${hovered}')
    const name = row.querySelector('.pname')
    const fullName = document.getElementById(name.getAttribute('aria-describedby'))
    return name.scrollWidth <= name.clientWidth || (fullName?.textContent === 'Project A' && fullName.checkVisibility({ checkOpacity: true }))
  })()`, 'hovering the project name reveals it in full even when actions reduce available space')
  const actionGeometry = await read(`(() => {
    const row = document.querySelector('${hovered}')
    const host = row.querySelector('.sb-host-tag').getBoundingClientRect()
    const actions = row.querySelector('.sb-proj-acts')
    return { width: row.clientWidth, hostWidth: host.width, hostRight: host.right, actionsLeft: actions.getBoundingClientRect().left,
      clickable: actions.children.length === 2 && [...actions.children].every(button => {
        const rect = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      }) }
  })()`)
  check(actionGeometry.hostWidth === projectRows[0].hostWidth && actionGeometry.hostRight <= actionGeometry.actionsLeft &&
    actionGeometry.clickable, 'Remote project actions shrank or obscured the host tag: ' +
    JSON.stringify({ before: projectRows[0].hostWidth, ...actionGeometry }))
  await capture('remote-project-actions')
  await driver.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await driver.pointFor('textarea[aria-label="描述任务"]') })
  await wait('!document.querySelector(".sb-remote-proj .pname[data-cut]") && !document.querySelector(".text-tooltip")', 'project labels and tooltips reset after hover')
  await read('window.desktopRemoteFixture.connected = false; window.desktopRemoteFixture.hideProvider = true')
  await wait('document.querySelector(".composer-notice:not(.is-info) button") != null', 'offline before Provider removal')
  await click('.composer-notice button')
  await wait('document.querySelector(".clibtn")?.textContent.includes("原 Provider")', 'missing Provider is not replaced')
  check(await read(sendDisabled), 'Missing Provider allowed submission')
  await read('window.desktopRemoteFixture.connected = false; window.desktopRemoteFixture.hideProvider = false')
  await wait('document.querySelector(".composer-notice:not(.is-info) button") != null', 'offline before Provider restore')
  await click('.composer-notice button')
  await wait(`!${sendDisabled}`, 'original Provider restored')

  return finalState
}
