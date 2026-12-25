export async function runOpeningMeasurement({ driver, options }) {
  const { read, wait, check, click, key, pointFor, send, fixture, insert, openWorkbench } = driver
    const bottom = '(() => { const el = document.querySelector(".chat"); return el && el.scrollHeight - el.scrollTop - el.clientHeight <= 2 })()'
    const samples = []
    const wheelUp = async () => {
      const point = await pointFor('.chat')
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: -10000 })
      await wait('document.querySelector(".chat").scrollTop < document.querySelector(".chat").scrollHeight - document.querySelector(".chat").clientHeight - 64', 'native upward scroll leaves latest')
    }
    for (let index = 0; index < 5; index++) {
      if (index > 0) await wheelUp()
      const before = await fixture()
      await read('window.openingPreviousChat = document.querySelector(".chat"); window.openingStartedAt = performance.now()')
      const session = index % 2 ? 'other-native' : 'old-native'
      await click(`[data-remote-session="${session}"]`)
      await wait('document.querySelector(".chat") !== window.openingPreviousChat && document.querySelector(".chat")?.textContent.includes("Remote history paragraph 79")', 'bounded remote history renders')
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const elapsedMs = await read('performance.now() - window.openingStartedAt')
      const after = await fixture()
      samples.push({ elapsedMs, historyRequests: after.historyCalls.length - before.historyCalls.length,
        commandRequests: after.commandCalls.length - before.commandCalls.length, catalogRequests: after.catalogCalls - before.catalogCalls })
      if (options.openingOnly) {
        await wait(bottom, 'each selected remote session opens at the latest message')
      }
    }
    if (options.openingOnly) {
      check(samples.every(sample => sample.commandRequests === 0), 'Opening history eagerly queried Provider commands')
      check(samples.every(sample => sample.historyRequests === 1), 'Opening history issued duplicate reads')
      await read('window.openingPreviousChat = document.querySelector(".chat"); window.openingPreviousSelection = document.querySelector("[data-remote-session][aria-current=true]"); window.desktopRemoteFixture.holdHistory = true')
      await click('[data-remote-session="other-native"]')
      await wait('typeof window.releaseHistory === "function"', 'history request held in flight')
      await wait('document.querySelector(".chat") !== window.openingPreviousChat && document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true"', 'pending target session publishes immediately')
      check(await read('document.querySelectorAll(".transcript-turn").length === 0 && !document.querySelector(".chat").textContent.includes("Remote history paragraph 79")'), 'Pending target displayed the previous session transcript')
      const pendingReads = (await fixture()).historyCalls.length
      await click('[data-remote-session="other-native"]')
      check((await fixture()).historyCalls.length === pendingReads, 'Repeated selection restarted its pending history read')
      await read(`window.pendingRemoteChat = document.querySelector('.chat')`)
      await openWorkbench()
      await click('.sb-navitem', 'Meta Prompts')
      await wait('document.querySelector(".meta-prompts-view .btn") != null', 'meta prompt opens while remote history is pending')
      await read('window.desktopRemoteFixture.holdHistory = false; window.releaseHistory(); delete window.releaseHistory')
      await wait('document.querySelector(".chat") === window.pendingRemoteChat && document.querySelector(".chat").textContent.includes("Remote history paragraph 79")', 'auxiliary page preserves and fills the mounted remote history')
      await click('.meta-prompts-view .btn.quiet', '返回会话')
      await wait('document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true"', 'meta prompt returns to selected remote session')
      await wait('document.querySelector(".chat").textContent.includes("Remote history paragraph 79")', 'delayed history fills the selected session')
      await wait(bottom, 'delayed history opens at bottom')
      await wait('document.querySelector(".model-effort-model")?.textContent === "qoder / Beta Default" && !document.querySelector(".composer-notice")', 'controls settled before the resize control')
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      // Let the mounted component issue its own bottom pin, then shrink the
      // viewport synchronously before the browser delivers that scroll event.
      await read(`(() => {
        const history = document.querySelector('.chat')
        const scrollTo = history.scrollTo
        const height = history.clientHeight
        window.openingQueuedPin = false
        history.scrollTo = function (...args) {
          scrollTo.apply(this, args)
          delete this.scrollTo
          this.style.maxHeight = (height - 48) + 'px'
          this.getBoundingClientRect()
          window.openingQueuedPin = true
        }
        const extra = document.createElement('div')
        extra.dataset.openingQueuedPin = 'true'
        extra.style.height = '900px'
        history.append(extra)
      })()`)
      await wait('window.openingQueuedPin', 'remote component pins before the queued-event viewport shrink')
      await wait(bottom, 'queued automatic pin preserves remote bottom following')
      await read('document.querySelector("[data-opening-queued-pin]").style.height = "1200px"')
      await wait(bottom, 'later content still follows after the queued pin')
      await read('document.querySelector("[data-opening-queued-pin]").remove(); document.querySelector(".chat").style.maxHeight = ""')
      await wait(bottom, 'queued-pin control restores the original viewport')
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      // A Provider notice disappearing grows the viewport. Force that native
      // clamp before content grows, while the browser's scroll event is queued.
      await read(`(() => {
        const history = document.querySelector('.chat')
        window.openingResizeSettled = false
        history.addEventListener('scroll', function settled() {
          if (history.scrollHeight - history.scrollTop - history.clientHeight > 2) return
          window.openingResizeSettled = true
          history.removeEventListener('scroll', settled)
        })
        history.style.maxHeight = (history.clientHeight - 48) + 'px'
      })()`)
      await wait('window.openingResizeSettled', 'smaller viewport native scroll settles at latest')
      const clamp = await read(`(() => {
        const history = document.querySelector('.chat')
        const before = { top: history.scrollTop, height: history.clientHeight }
        history.style.maxHeight = ''
        const after = { top: history.scrollTop, height: history.clientHeight }
        const extra = document.createElement('div')
        extra.dataset.openingResize = 'true'
        extra.style.height = '900px'
        history.append(extra)
        return { before, after, distance: history.scrollHeight - history.scrollTop - history.clientHeight }
      })()`)
      check(clamp.after.height > clamp.before.height && Math.abs(clamp.before.top - clamp.after.top - (clamp.after.height - clamp.before.height)) <= 1 && clamp.distance > 800, 'Viewport/content control did not produce a real queued upward clamp')
      await wait(bottom, 'late history layout remains at bottom')
      await wheelUp()
      const position = await read('document.querySelector(".chat").scrollTop')
      await read('document.querySelector("[data-opening-resize]").style.height = "1200px"')
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      check(await read(`Math.abs(document.querySelector(".chat").scrollTop - ${position}) < 2`), 'Remote layout pulled the reader away from older messages')
      await click('textarea[aria-label="描述任务"]'); await insert('/skill')
      await wait('document.querySelector(".slash-item")?.textContent.includes("skill:host-only")', 'slash commands still load on demand')
      check((await fixture()).commandCalls.length === 1, 'Slash query was duplicated across remote opens')
      await read(`window.openingHistory = window.scry.desktopRemote.history;
        window.scry.desktopRemote.history = (...args) => args[1].externalSessionId === 'old-native'
          ? new Promise(resolve => { window.releaseOldOpening = () => window.openingHistory(...args).then(resolve) })
          : window.openingHistory(...args); true`)
      await click('[data-remote-session="old-native"]')
      await wait('typeof window.releaseOldOpening === "function"', 'old selection read pending')
      await click('[data-remote-session="other-native"]')
      await wait('document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true"', 'newer selection wins')
      await read('window.releaseOldOpening()')
      await wait('document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true" && document.querySelector(".chat").textContent.includes("Remote history paragraph 79")', 'late history does not replace the newer selection')
      await read(`window.scry.desktopRemote.history = async () => { throw new Error("Error invoking remote method 'desktopRemote:history': Error: desktop_tls_request_eof") }; true`)
      await click('[data-remote-session="old-native"]')
      await wait('document.querySelector(".chat-state-slot > .empty-state[data-status=error][role=alert]")?.textContent.includes("没能读取「Old session」的历史") && document.querySelector(".chat-state-slot > .empty-state[data-status=error] button") != null', 'prepared history error is actionable')
      check(await read('!document.querySelector("#main-pane").textContent.includes("Error invoking remote method")'), 'Prepared history exposed the IPC wrapper')
      check(await read('document.querySelector("[data-remote-session=old-native]")?.getAttribute("aria-current") === "true" && document.querySelectorAll(".transcript-turn").length === 0'), 'Failed target displayed previous session content')
      await read('window.scry.desktopRemote.history = window.openingHistory; true')
      await click('[data-remote-session="old-native"]')
      await wait('document.querySelector(".chat").textContent.includes("Remote history paragraph 79") && !document.querySelector(".chat-state-slot > .empty-state[data-status=error]")', 'explicit selection retries failed history')
      await read(`(() => {
        let held = false
        window.scry.desktopRemote.history = async (...args) => {
          const page = await window.openingHistory(...args)
          if (args[1].externalSessionId !== 'other-native') return page
          const title = held ? 'Update after opening' : 'Snapshot before update'
          if (!held) {
            held = true
            await new Promise(resolve => { window.releaseOutdatedOpening = resolve })
          }
          return { ...page, turns: [{ ...page.turns[0], userText: title }] }
        }
      })()`)
      await click('[data-remote-session="other-native"]')
      await wait('typeof window.releaseOutdatedOpening === "function" && document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true"', 'original open pending for the same session')
      await read('window.publishFixtureRemoteUpdate({ history: true })')
      await wait('document.querySelector(".chat").textContent.includes("Update after opening")', 'subscribed history arrives before the held opening reply')
      await read('window.releaseOutdatedOpening(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      check(await read('document.querySelector(".chat").textContent.includes("Update after opening") && !document.querySelector(".chat").textContent.includes("Snapshot before update")'), 'Delayed opening snapshot replaced a newer subscription page')
      await read('window.scry.desktopRemote.history = window.openingHistory; true')
    }
    if (options.openingOnly) await verifyOpeningWithoutArchive({ read, wait, check, click })
    return { remoteSessionOpening: { samples, nativeSelection: true, nativeScroll: true, bottomChecked: options.openingOnly, atomicSelection: options.openingOnly, pendingSupersession: options.openingOnly, preparedFailureVisible: options.openingOnly,
      noLocalExecution: (await fixture()).localStarts === 0, onDemandCommands: options.openingOnly, liveBeforeArchive: options.openingOnly } }
  }

async function verifyOpeningWithoutArchive({ read, wait, check, click }) {
  await click('[data-remote-session="other-native"]')
  await wait('document.querySelector("[data-remote-session=other-native]")?.getAttribute("aria-current") === "true" && document.querySelector(".chat")?.textContent.includes("Remote history paragraph 79")', 'idle session selected before live reopen')
  await read(`Object.assign(window.desktopRemoteFixture, {
    openingWithoutArchive: true, sessionActive: true, holdOpeningLive: true, holdOpeningTrace: true
  }); window.publishFixtureRemoteUpdate({ catalog: true }); true`)
  await wait('document.querySelector("[data-remote-session=old-native].running") !== null', 'catalog reports the live session')
  // Record the UI across the entire open, not just after live evidence has arrived.
  await read(`window.openingGapShown = false; window.openingGapObserver = new MutationObserver(() => {
    window.openingGapShown ||= !!document.querySelector('.chat-state-slot > .empty-state[data-status]');
  }); window.openingGapObserver.observe(document.body, { childList: true, subtree: true }); true`)
  await click('[data-remote-session="old-native"]')
  await wait('typeof window.releaseOpeningLive === "function"', 'live lookup held while archive read resolves')
  await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  check(await read('document.querySelector(".chat").getAttribute("aria-busy") === "true" && !window.openingGapShown'), 'Archive miss was reported while live lookup was pending')
  await read('window.desktopRemoteFixture.holdOpeningLive = false; window.releaseOpeningLive(); true')
  await wait('typeof window.releaseOpeningTrace === "function"', 'live trace is held after the run is found')
  check(await read('document.querySelector(".chat").getAttribute("aria-busy") === "true" && !window.openingGapShown'), 'Archive miss was reported while live trace was pending')
  await read('window.desktopRemoteFixture.holdOpeningTrace = false; window.releaseOpeningTrace(); true')
  await wait('document.querySelector(".chat")?.textContent.includes("host ui continue")', 'live trace opens without archived history')
  check(await read('window.openingGapObserver.disconnect(); !window.openingGapShown'), 'Missing-evidence notice flashed during live opening')
  await click('[data-remote-session="other-native"]')
  await wait('document.querySelector(".chat-state-slot > .empty-state[data-status=unavailable]")?.textContent.includes("未取得会话历史")', 'confirmed idle session still reports missing archive')
}
