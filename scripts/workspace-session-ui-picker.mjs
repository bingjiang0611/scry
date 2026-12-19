import assert from 'node:assert/strict'

export async function assertPickerAnchored(evaluate) {
  const geometry = await evaluate(`(async () => {
    // The branch list replaces the loading row. Allow ResizeObserver to reposition the resized panel.
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const picker = document.querySelector('.workspace-picker').getBoundingClientRect()
    const expanded = document.querySelector('[data-workspace-menu][aria-expanded="true"]')
    const anchor = expanded.getBoundingClientRect()
    const band = document.querySelector('.composer[data-overlay-band="bottom"]').getBoundingClientRect()
    const shell = document.querySelector('.composer-shell').getBoundingClientRect()
    const strip = document.querySelector('.workspace-context-strip').getBoundingClientRect()
    return { top: picker.top, bottom: picker.bottom, width: picker.width, left: picker.left, right: picker.right,
      menu: expanded.dataset.workspaceMenu, anchorLeft: anchor.left, anchorRight: anchor.right,
      bandTop: band.top, viewport: innerWidth, stripHeight: strip.height, shellTop: shell.top, stripBottom: strip.bottom,
      modal: Boolean(document.querySelector('.workspace-picker[aria-modal="true"], .workspace-apply, .workspace-picker-layer')),
      extraCopy: document.querySelectorAll('.workspace-composer-context > p, .workspace-context-recovery').length }
  })()`)
  // The composer reserves a bottom band with a 16px gutter.
  assert.ok(geometry.top >= 0 && Math.abs(geometry.bandTop - geometry.bottom - 16) < 2 && geometry.width <= 320, JSON.stringify(geometry))
  // Horizontally it follows its trigger: refs right-aligned, workspace left-aligned, clamped by the 16px gutter.
  const edge = geometry.menu === 'refs' ? geometry.anchorRight - geometry.width : geometry.anchorLeft
  const expectedLeft = Math.min(Math.max(edge, 16), Math.max(16, geometry.viewport - 16 - geometry.width))
  assert.ok(Math.abs(geometry.left - expectedLeft) < 2, JSON.stringify(geometry))
  assert.ok(geometry.left >= 16 && geometry.right <= geometry.viewport - 16)
  assert.ok(geometry.stripHeight <= 32 && geometry.stripBottom <= geometry.shellTop, JSON.stringify(geometry))
  assert.equal(geometry.modal, false)
  assert.equal(geometry.extraCopy, 0, 'ordinary selection is a compact strip, not a preparation dashboard')
}

export async function assertCompactMenus({ cdp, evaluate, click, key, wait, screenshot, newDraft, cwd, openPicker }) {
  await click('[data-workspace-menu="refs"]')
  await wait(() => evaluate(`!document.querySelector('.workspace-picker')`), 'trigger toggles its menu closed')
  await click('[data-workspace-menu="workspace"]')
  await wait(() => evaluate(`document.querySelectorAll('.workspace-mode-choice')[1]?.disabled === false`), 'workspace menu ready')
  await assertPickerAnchored(evaluate)
  assert.ok(await evaluate(`document.querySelectorAll('.workspace-mode-choice')[1].title.includes('不复制当前工作区未提交的文件')`))
  assert.equal(await evaluate(`document.querySelector('.main-area')?.inert`), false, 'popover does not inert the conversation')
  await key('Escape', 'Escape', 27)
  assert.equal(await evaluate(`document.activeElement?.dataset.workspaceMenu`), 'workspace')
  await openPicker()
  await click('textarea')
  await wait(() => evaluate(`!document.querySelector('.workspace-picker') && document.activeElement?.tagName === 'TEXTAREA'`), 'outside click dismisses without stealing focus')

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 900, deviceScaleFactor: 1, mobile: false })
  await openPicker()
  await screenshot('picker-narrow')
  await key('Escape', 'Escape', 27)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  for (const theme of ['light', 'dark']) {
    await evaluate(`localStorage.setItem('scry.theme', ${JSON.stringify(theme)})`)
    await cdp.send('Page.reload')
    await wait(() => evaluate(`document.documentElement?.dataset.theme === ${JSON.stringify(theme)} && Boolean(document.querySelector('.workspace-context-strip'))`), `${theme} picker preference after reload`)
    await newDraft(cwd)
    await openPicker()
    assert.ok(await evaluate(`document.activeElement === document.querySelector('.workspace-ref-search input')`),
      `${theme} branch search accepts keystrokes immediately after reload`)
    await screenshot(`picker-${theme}-compact`)
    if (theme === 'light') await key('Escape', 'Escape', 27)
  }
}

export async function assertPendingDraft(cdp, prompt) {
  // Inspect before Debugger.pause: this fixture's DOM evaluation stalls once paused.
  const response = await cdp.send('Runtime.evaluate', { expression: `({ input: document.querySelector('textarea')?.value,
    disabled: document.querySelector('.send')?.disabled })`, awaitPromise: false, returnByValue: true })
  assert.equal(response.exceptionDetails, undefined)
  const pending = response.result.value
  assert.equal(pending.input, prompt, 'preparation retains the real composer draft until ACK')
  assert.equal(pending.disabled, true, 'preparation blocks duplicate sends')
}

export async function assertNewWorktreeDefaults(evaluate) {
  const state = await evaluate(`({ title: document.querySelector('[data-workspace-menu="workspace"]')?.title,
    mode: document.querySelector('[data-workspace-menu="workspace"]')?.textContent,
    form: Boolean(document.querySelector('.workspace-new-branch, .workspace-apply')) })`)
  assert.equal(state.form, false)
  assert.ok(state.mode.includes('新建 worktree'))
  const name = state.title.match(/scry\/[a-f0-9]{8}/)?.[0]
  assert.match(name, /^scry\/[a-f0-9]{8}$/)
  return name
}
