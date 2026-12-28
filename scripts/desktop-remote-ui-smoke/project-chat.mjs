// Model a phone turn that starts and ends between two idle snapshots.
export async function runProjectChat(driver) {
  const { read, wait, check, click, insert, fixture, composerValue, openWorkbench } = driver
  const project = '.sb-remote-proj[data-connection-id="fixture-connection"] .sb-proj-head[aria-label$="/fixture/project-a"]'
  const draft = 'textarea[aria-label="描述任务"]'
  const sent = (await fixture()).submitInputs.length
  await read(`(() => {
    localStorage.setItem('scry.meta-prompts.v1', JSON.stringify([{id: 'remote-meta', title: 'Remote routing', body: 'host scoped prompt'}]))
    const rootId = crypto.randomUUID()
    const conversationId = crypto.randomUUID()
    const task = { taskId: 'mobile', conversationId, parentRunId: 'root-turn', title: 'Phone checks',
      providerId: 'qoder', status: 'blocked', blocker: 'question', historyRevision: 1 }
    const check = (id, query) => {
      if (id !== 'fixture-connection' || query.cwd !== '/fixture/project-a' || (query.rootId && query.rootId !== rootId))
        throw new Error('Wrong project')
    }
    window.desktopRemoteFixture.projectRevision = 1
    const api = window.scry.desktopRemote
    const catalog = api.catalog.bind(api)
    api.catalog = async (...args) => {
      const next = await catalog(...args)
      const main = { sessionId: rootId, externalSessionId: 'adopted-project', projectMain: true,
        providerId: 'qoder', cwd: '/fixture/project-a', label: 'Project goal', ts: 1234,
        isActive: true, pendingQuestions: 1 }
      return { ...next, sessions: [...next.sessions, main] }
    }
    window.scry.desktopRemote.projectChat = async (id, query) => {
      check(id, query)
      if (window.desktopRemoteFixture.requireRoot && query.rootId !== rootId) throw new Error('Expected the existing root')
      return { cwd: query.cwd, rootId, historyRevision: window.desktopRemoteFixture.projectRevision,
        providerId: 'qoder', tasks: [task], hasMore: false }
    }
    window.scry.desktopRemote.projectHistory = async (id, query) => {
      check(id, query)
      if (query.rootId !== rootId || ![rootId, conversationId].includes(query.conversationId)) throw new Error('Wrong thread')
      const results = query.conversationId === rootId
        ? ['Root report', 'Phone completed'].slice(0, window.desktopRemoteFixture.projectRevision)
        : ['Task report']
      return { source: 'managed_conversation', offset: 0, hasOlder: false, completeness: 'complete',
        turns: results.map((text, i) => ({ runId: query.conversationId + '-' + i, userText: 'Check ' + i, items: [{ kind: 'output', text }] })) }
    }
  })()`)
  await click(project)
  await wait('document.body.innerText.includes("Root report")', 'remote project history')
  check(!await read('document.body.innerText.includes("Phone completed")'), 'Phone turn already appeared')
  await click(draft)
  await insert('draft in root')
  await read('window.desktopRemoteFixture.projectRevision++; window.publishFixtureRemoteUpdate({ runs: true })')
  await wait('document.body.innerText.includes("Phone completed")', 'idle phone turn reaches the project')
  check(await read(composerValue) === 'draft in root', 'History refresh discarded the root draft')
  await click('.project-chat-task', 'Phone checks')
  await wait('document.body.innerText.includes("Task report")', 'remote child history')
  check(await read(composerValue) === '', 'Child received the project draft')
  await openWorkbench()
  await click('.sb-navitem', 'Meta Prompts')
  await click('.meta-prompts-view .btn', '放入当前会话')
  await wait(`document.body.innerText.includes("Task report") && ${composerValue} === 'host scoped prompt'`, 'meta prompt returns to the child')
  await click(project)
  await wait(`document.body.innerText.includes("Phone completed") && ${composerValue} === 'draft in root'`, 'project name restores the root and its draft')
  await read('window.refreshFixtureCatalog()')
  await click('[data-remote-session="old-native"]')
  await wait('document.querySelector(\'[data-remote-session="old-native"]\')?.getAttribute("aria-current") === "true"', 'open the ordinary thread')
  check(await read('document.querySelector(\'[data-remote-session="adopted-project"]\') == null'), 'Project root was duplicated as a native session')
  check(await read('document.querySelector(".sb-remote-proj .sb-sess[data-remote-project-main]") == null'), 'Project root was duplicated below its heading')
  await click('.sb-activity-toggle')
  const entry = '.sb-activity .sb-sess[data-remote-project-main]'
  await wait(`document.querySelectorAll('${entry}').length === 1 && document.querySelector('${entry}').classList.contains('waiting')`, 'project waiting in Activity')
  check(await read(`!document.querySelector('${entry}').closest('.sb-sess-row').querySelector('.sb-sess-acts')`), 'Activity offered a native operation on a project')
  await read('window.desktopRemoteFixture.requireRoot = true')
  await click(entry)
  await wait(`document.body.innerText.includes("Phone completed") && ${composerValue} === 'draft in root'`, 'activity opens verified root and its saved draft')
  await wait(`document.querySelector('${entry}')?.getAttribute('aria-current') === 'true'`, 'active root in Activity')
  await click('.project-chat-task', 'Phone checks')
  await wait('document.body.innerText.includes("Task report")', 'task while Activity is visible')
  const rootMarkedOnChild = await read(`document.querySelector('${entry}')?.getAttribute('aria-current') === 'true'`)
  await click('.sb-activity-toggle')
  await click('#sidebar-pane-view-scheduling')
  const sched = '.sb-sched-proj[data-sched-project="remote:fixture-connection:/fixture/project-a"]'
  const schedMain = `${sched} .sb-proj-head`
  const schedToggle = `${sched} .sb-proj-toggle`
  const schedThread = `${sched} .sb-sched-thread`
  await wait(`Boolean(document.querySelector(${JSON.stringify(schedThread)}))`, 'scheduling lists the remote task')
  check(await read(`document.querySelector(${JSON.stringify(schedThread)})?.textContent.includes('等待回答')`), 'scheduling hides the real task status')
  check(await read(`getComputedStyle(document.querySelector(${JSON.stringify(schedThread + ' .sb-sched-thread-title')})).textOverflow === 'ellipsis' && Boolean(document.querySelector(${JSON.stringify(schedThread)})?.getAttribute('title'))`), 'scheduling thread titles do not truncate with a tooltip')
  await click(schedMain)
  await wait(`document.body.innerText.includes("Phone completed") && ${composerValue} === 'draft in root'`, 'scheduling main with saved draft')
  await wait(`document.querySelector(${JSON.stringify(schedMain)})?.getAttribute('aria-current') === 'page'`, 'scheduling main selected')
  await click(schedToggle)
  await wait(`document.querySelector(${JSON.stringify(schedToggle)})?.getAttribute('aria-expanded') === 'false' && document.querySelector(${JSON.stringify(schedMain)})?.getAttribute('aria-current') === 'page'`, 'arrow only folds scheduling threads')
  await click(schedToggle)
  await wait(`document.querySelector(${JSON.stringify(schedToggle)})?.getAttribute('aria-expanded') === 'true'`, 'scheduling threads reopen')
  await click(schedThread)
  await wait(`document.body.innerText.includes("Task report")`, 'scheduling opens full child conversation')
  await wait(`document.querySelector(${JSON.stringify(schedThread)})?.getAttribute('aria-current') === 'true'`, 'scheduling child active')
  check(!await read(`document.querySelector(${JSON.stringify(schedMain)})?.getAttribute('aria-current') === 'page'`), 'scheduling marks main current on child')
  await click(schedMain)
  await wait(`document.body.innerText.includes("Phone completed") && ${composerValue} === 'draft in root'`, 'return to main from scheduling child')
  await click('#sidebar-pane-view-sessions')
  await checkLatestLocalSelection(driver)
  check(!rootMarkedOnChild, 'Activity reports the parent as current while viewing a child')
  const after = await fixture()
  check(after.localStarts === 0 && after.submitInputs.length === sent, 'Navigation or insertion sent a prompt')
  return { projectChat: { idleRefresh: true, taskMetaPrompt: true, distinctDrafts: true, noDispatch: true,
    activityOpensRoot: true, activeThread: true, latestSelection: true, schedulingMain: true, schedulingFold: true, schedulingChild: true } }
}

async function checkLatestLocalSelection({ read, wait, click, check }) {
  const first = '.sb-proj-head[data-project-path="/fixture/pinned"]'
  const second = '.sb-proj-head[data-project-path="/fixture/recent"]'
  const intended = await read(`(() => {
    const pages = ['/fixture/pinned', '/fixture/recent'].map(cwd => ({
      id: crypto.randomUUID(), cwd, title: 'Project', projectMain: true, turnCount: 0, revision: 0
    }))
    window.releaseProjectReads = []
    window.scry.conversations.projectChat = ({ cwd }) => new Promise(resolve => {
      const rootId = pages.find(page => page.cwd === cwd).id
      window.releaseProjectReads.push(() => resolve({ cwd, rootId, tasks: [], hasMore: false }))
    })
    window.scry.conversations.read = async id => ({ summary: pages.find(page => page.id === id), bindings: [], turns: [] })
    return pages[0].id
  })()`)
  await click(first)
  await click(second)
  await click(first)
  await read('window.releaseProjectReads.splice(0).reverse().forEach(release => release())')
  const active = 'document.querySelector(".conversation-chat")?.dataset.conversationId'
  await wait(`Boolean(${active})`, 'a selected local project')
  check(await read(active) === intended, 'The last click on A was lost during A → B → A navigation')
}
