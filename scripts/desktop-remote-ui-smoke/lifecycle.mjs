export async function runLifecycle({ driver }) {
  const { read, wait, check, click, key, capture, fixture, pointFor, send, remoteShown } = driver
    const hoverOld = async () => send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await pointFor('[data-remote-session="old-native"]') })
    await wait('document.querySelector(".turn-branch-btn") != null', 'verified remote fork boundary')
    await click('.turn-branch-btn')
    await wait('document.querySelector(\'[data-remote-session="forked-native"]\')?.classList.contains("active")', 'forked remote session selected')
    const forks = (await fixture()).forks
    const expectedFork = { providerId: 'claude', cwd: '/fixture/project-a', sourceSessionId: 'old-native', sourceRunId: 'old-run', sourceProviderTurnId: 'old-provider-turn', sourceForkTurnId: 'old-fork-turn', model: { id: 'alpha-default', providerId: 'claude' }, permissionMode: 'default' }
    check(forks.length === 1 && forks[0].id === 'fixture-connection' && Object.entries(expectedFork).every(([field, value]) => JSON.stringify(forks[0].request[field]) === JSON.stringify(value)), 'Fork did not preserve canonical host/session/turn identity: ' + JSON.stringify(forks))
    await hoverOld()
    await click('button[aria-label="存档会话：Remote renamed"]')
    await wait('!document.querySelector(\'[data-remote-session="old-native"]\')', 'archived remote session removed from sidebar')
    check(!await read('document.querySelector(".sb-archive-toggle")'), 'Sidebar still exposes archived remote sessions')
    await click('.sb-settings')
    await click('.settings-rail [role="tab"]', '已存档会话')
    await wait('document.querySelector(\'[data-archived-remote-session="old-native"]\') != null', 'archived remote session listed in settings')
    await wait('document.querySelector(\'[data-open-archived-conversation="local-archive"]\') != null', 'local managed archive listed alongside the remote session')
    await capture('remote-archived-settings')
    const bulk = await read(`(() => {
      const button = document.querySelector('.settings-modal .arch-head .arch-danger')
      return { label: button?.textContent.trim(), disabled: button?.disabled }
    })()`)
    check(bulk.label?.includes('本机') && bulk.label.includes('旧版存档会话'), 'Local bulk deletion does not name its scope: ' + JSON.stringify(bulk))
    check(bulk.disabled, 'Remote and managed archives must not enable bulk deletion of local legacy sessions')
    const archiveBadge = `[...document.querySelectorAll('.settings-rail [role="tab"]')].find(tab => tab.textContent.includes('已存档会话'))?.querySelector('.tab-count')`
    const retainedArchive = `document.querySelector('[data-archived-remote-session="old-native"]') != null`
    const archiveProblem = `.arch-list .empty-state[role="alert"]`
    await read('window.desktopRemoteFixture.catalogFailure = true; window.refreshFixtureCatalog()')
    await wait(`document.querySelector('${archiveProblem}')?.textContent.includes('没能读取「Fixture desktop」的存档')`, 'remote archive read failure shown in settings')
    check(await read(`${retainedArchive} && !(${archiveBadge}) && !document.querySelector('.settings-modal').textContent.includes('fixture catalog unavailable')`), 'Unread remote archive lost cached rows, leaked its raw error, or claimed an authoritative count')
    await read('window.desktopRemoteFixture.catalogFailure = false')
    await click(archiveProblem + ' button')
    await wait(`!document.querySelector('${archiveProblem}') && ${retainedArchive} && Boolean(${archiveBadge})`, 'safe catalog retry restored the confirmed archived count')
    await read('window.desktopRemoteFixture.connected = false; window.refreshFixtureConnections()')
    await wait('document.querySelector(\'button[aria-label="取消存档：Remote renamed"]\')?.disabled', 'offline restore disabled')
    check(await read('document.querySelector(\'button[aria-label="删除 Scry 副本"]\')?.disabled'), 'Offline deletion remained enabled')
    await read('window.desktopRemoteFixture.connected = true; window.refreshFixtureConnections()')
    await wait('document.querySelector(\'button[aria-label="取消存档：Remote renamed"]\')?.disabled === false', 'online restore enabled')
    await click('button[aria-label="取消存档：Remote renamed"]')
    await wait('!document.querySelector(\'[data-archived-remote-session="old-native"]\') && document.querySelector(\'[data-remote-session="old-native"]\') != null', 'restore returns session to sidebar')
    await key('Escape')
    await hoverOld()
    await click('button[aria-label="存档会话：Remote renamed"]')
    await wait('!document.querySelector(\'[data-remote-session="old-native"]\')', 'restored session can be archived again')
    await click('.sb-settings')
    await click('.settings-rail [role="tab"]', '已存档会话')
    await wait('document.querySelector(\'[data-archived-remote-session="old-native"]\') != null', 'rearchived remote session in settings')
    await click('button[aria-label="删除 Scry 副本"]')
    await wait('Array.from(document.querySelectorAll(".modal-head")).some(node => node.textContent.includes("Fixture desktop"))', 'delete confirmation names remote host')
    check(await read(`Array.from(document.querySelectorAll('.modal-body')).some(body =>
      body.textContent.includes('Remote renamed') && body.textContent.includes('工作区文件与 Provider 原始数据保留'))`),
      'Remote deletion must name the session and the data that will be retained')
    await capture('remote-archive-confirmation')
    await click('.modal-foot button', '取消')
    check((await fixture()).deletions.length === 0, 'Cancel deleted remote data')
    await click('button[aria-label="删除 Scry 副本"]')
    await read('window.desktopRemoteFixture.deleteFailure = true')
    await click('.modal-foot button', '删除 Scry 副本')
    await wait('document.querySelector(".arch-failures")?.textContent.includes("fixture deletion failed")', 'failed deletion is visible')
    check((await fixture()).deletions.length === 1, 'Failed deletion was retried automatically')
    await read('window.desktopRemoteFixture.deleteFailure = false')
    await click('button[aria-label="删除 Scry 副本"]')
    await click('.modal-foot button', '删除 Scry 副本')
    await wait('!document.querySelector(\'[data-archived-remote-session="old-native"]\')', 'deleted archived session removed after host acknowledgement')
    const calls = (await fixture()).deletions
    check(await read('document.querySelector(\'[data-open-archived-conversation="local-archive"]\') != null && document.querySelector(".settings-modal .arch-head .arch-danger")?.disabled'), 'Remote deletion changed the local archive scope')
    check(calls.length === 2 && calls.every(call => call.id === 'fixture-connection' && call.request.externalSessionId === 'old-native' && call.request.cwd === '/fixture/project-a' && call.request.confirmed === true), 'Deletion used the wrong remote authority')
    check((await fixture()).localStarts === 0 && (await fixture()).submitInputs.length === 0, 'Session operations sent a task')
    return { remoteSessionLifecycle: { forkBoundary: true, forkSelection: true, archiveRequired: true, settingsArchiveList: true, archiveFailureNotZero: true, noSidebarArchiveEntry: true, restoreToSidebar: true, offlineDisabled: true, deleteConfirmation: true, cancelNoWrite: true, failureVisible: true, noAutomaticRetry: true, hostIdentity: true, noTaskSent: true } }
  }
