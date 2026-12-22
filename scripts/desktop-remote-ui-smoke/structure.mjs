export async function runStructure({ driver }) {
  const { contents, read, wait, check, send, click, insert, capture, remoteShown, openWorkbench } = driver
    const remotePanel = '#remote-right-surface-pane'
    let accept = false
    const dialogs = []
    const dialogHandler = (_event, method, params) => {
      if (method !== 'Page.javascriptDialogOpening') return
      dialogs.push(params)
      void send('Page.handleJavaScriptDialog', { accept })
    }
    await send('Page.enable')
    contents.debugger.on('message', dialogHandler)
    try {
      await read('window.structureEntries = []; window.structureNativeCalls = 0; const animate = Element.prototype.animate; Element.prototype.animate = function(frames, options) { if (this.matches(".main-content")) window.structureEntries.push(options.duration); return animate.call(this, frames, options) }; document.startViewTransition = () => { window.structureNativeCalls++; throw new Error("Native capture forbidden") }; undefined')
      for (const theme of ['light', 'dark']) {
        await read('document.documentElement.dataset.theme = ' + JSON.stringify(theme))
        await click('[data-remote-session="old-native"]')
        await wait(remoteShown, 'remote context selected')
        await wait('document.querySelector(".chat")?.textContent.includes("Remote history paragraph 79")', 'remote history loaded')
        if (await read('document.querySelector(".panel-pill:not(.summary-pill)[aria-pressed]").getAttribute("aria-pressed") !== "true"')) await click('.panel-pill:not(.summary-pill)[aria-pressed]')
        await wait('document.querySelector("#remote-right-surface-pane").getBoundingClientRect().width > 0', 'remote pane visible')
        await click(remotePanel + ' button[aria-label="添加 Surface"]')
        await click('.surface-menu [role=menuitem]', '文件')
        await wait(`document.querySelector('${remotePanel} file-tree-container')?.shadowRoot.querySelector('[data-item-path="notes.txt"]') != null`, 'editable host file tree')
        await click(remotePanel + ' file-tree-container >>> [data-item-path="notes.txt"]')
        await wait('document.querySelector("#remote-right-surface-pane textarea")?.value === "original remote file"', 'host file content')
        await click(remotePanel + ' textarea'); await insert(' unsaved remote edit')
        await wait('document.querySelector("#remote-right-surface-pane .workspace-editorbar .primary")?.disabled === false', 'dirty remote file')
        await read('Promise.allSettled(document.getAnimations().filter(a => a.id === "scry-structure" || a.id === "scry-pane").map(a => a.finished)).then(() => true)')
        await openWorkbench()
        const before = await read('window.structureEntries.length')
        const count = dialogs.length
        accept = false
        await click('.sb-nav .sb-navitem:first-child')
        check(dialogs.length === count + 1 && dialogs.at(-1).message.includes('远程文件'), 'Native confirmation did not precede remote navigation')
        check(await read('window.structureEntries.length') === before, 'Cancelled remote navigation started an entrance')
        check(await read(remoteShown + ' && document.querySelector("#remote-right-surface-pane textarea").value.includes("unsaved remote edit")'), 'Cancel discarded remote selection or edit')
        await capture('structure-remote-' + theme + '-cancelled')
        accept = true
        await click('.sb-nav .sb-navitem:first-child')
        await wait('document.querySelector(".analytics-page") != null', 'confirmed remote navigation')
        check(await read('window.structureEntries.length') > before, 'Confirmation positive control has no page entrance')
        await capture('structure-remote-' + theme)
      }
      check(await read('window.structureNativeCalls === 0 && window.desktopRemoteFixture.localWorkspaceCalls.length === 0 && window.desktopRemoteFixture.workbenchCalls.every(call => call.request.method !== "workspaceWrite")'), 'Remote structure used native capture, local fallback or a write')
      const hoverProject = async (name) => {
        const point = await driver.pointFor(`.sb-remote-proj .sb-proj-head[aria-label^="${name} · "]`)
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      }
      await hoverProject('Project B')
      await click('button[aria-label="管理项目 Project B · /fixture/project-b"]')
      await wait('document.querySelector(".sb-project-menu") != null', 'remote project menu opens')
      check(await read('!document.querySelector(".sb-project-menu").textContent.includes("在 Finder 中显示")'), 'Remote project menu unexpectedly showed Reveal in Finder')
      await click('.sb-project-menu [role=menuitem]', '置顶项目')
      await wait('window.desktopRemoteFixture.projectActions.some(a => a.cwd === "/fixture/project-b" && a.action.kind === "pin" && a.action.pinned === true)', 'remote project pinned')
      await wait('document.querySelector(\'.sb-remote-proj .sb-project-pin\') != null', 'pinned icon rendered on remote project')
      await hoverProject('Project B')
      await click('button[aria-label="管理项目 Project B · /fixture/project-b"]')
      await click('.sb-project-menu [role=menuitem]', '编辑项目名称')
      await wait('document.querySelector(".project-dialog input") != null', 'remote project rename dialog')
      await read('document.querySelector(".project-dialog input").select()')
      await insert('Project B Renamed')
      await driver.formEnter()
      await wait('document.querySelector(\'button[aria-label="管理项目 Project B Renamed · /fixture/project-b"]\') != null', 'remote project renamed in sidebar')
      await hoverProject('Project B Renamed')
      await click('button[aria-label="管理项目 Project B Renamed · /fixture/project-b"]')
      await click('.sb-project-menu [role=menuitem]', '移除项目')
      await wait('document.querySelector(".project-dialog .btn.danger") != null', 'remote project remove confirmation dialog')
      await click('.project-dialog .btn.danger', '移除项目')
      await wait('!document.querySelector(\'button[aria-label="管理项目 Project B Renamed · /fixture/project-b"]\')', 'removed remote project hidden from sidebar')
      return { remoteStructure: { themes: ['light', 'dark'], realDialogConfirmBeforeEntry: true, cancelNoTransition: true, cancelKeepsEdit: true, acceptNavigates: true, hostScopedFileTransport: true, noWriteOrLocalFallback: true, remoteProjectMenu: true } }
    } finally { contents.debugger.removeListener('message', dialogHandler) }
}
