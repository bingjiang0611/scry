import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PNG } from 'pngjs'
import { connectCdp, rendererEvaluator } from './electron-security-cdp.mjs'
import { nativeUiPointer } from './native-ui-pointer.mjs'

const json = JSON.stringify

async function until(label, check) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error('Open Artifacts timed out at ' + label)
}

async function captureEditor(shell, path) {
  // An occluded macOS child may return its flat background before the first composite.
  await rendererEvaluator(shell)(`(${nativeUiPointer.toString()})("iframe", {timeoutMs: 15000})`)
  // The Shell fades out a non-interactive loading layer after the iframe becomes clickable.
  await until('editor transition', () => rendererEvaluator(shell)(`
    !document.getAnimations().some(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))
  `))
  await until('editor paint', async () => {
    const { data } = await shell.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    const bytes = Buffer.from(data, 'base64')
    writeFileSync(path, bytes)
    const pixels = PNG.sync.read(bytes).data
    // Each test document has contrasting text. A background plus a one-pixel
    // window edge can have two colours while the entire editor is still blank.
    let dark = 255, light = 0
    for (let offset = 0; offset < pixels.length; offset += 4) {
      dark = Math.min(dark, pixels[offset])
      light = Math.max(light, pixels[offset])
      if (light - dark > 100) return true
    }
    return false
  })
}

async function click(cdp, { x, y }, count = 1) {
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount })
    }
  }
}

function saved(project, kind, text) {
  const file = kind === 'design' ? 'project/Main.dc.html' : 'project/slides/cover.html'
  const files = kind === 'docs'
    ? readdirSync(join(project, 'doc/tabs')).filter(name => name.endsWith('.json')).map(name => 'doc/tabs/' + name)
    : [file]
  return files.some(path => readFileSync(join(project, path), 'utf8').includes(text))
}

// Click the heading in the actual WebContentsView. The design canvas rasterizes its
// artboard until a double click opens the inline text editor in a nested frame.
async function editHeading(shell, frame, kind, expected, replacement) {
  const inspect = rendererEvaluator(frame)
  const top = rendererEvaluator(shell)
  await top(`(${nativeUiPointer.toString()})("iframe", {timeoutMs: 15000})`)
  const origin = await top('document.querySelector("iframe").getBoundingClientRect().toJSON()')
  const point = () => until(kind + ' title', () => inspect(`(() => {
    const nodes = [...document.querySelectorAll(${json(kind === 'design' ? '[data-board-chrome]' : 'h1')})]
    const node = nodes.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0]
    if (!node || !node.clientWidth) return
    const rect = node.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  })()`))
  const title = kind === 'design'
    ? '[...document.querySelectorAll("iframe")].find(f => f.contentDocument?.querySelector("h1"))?.contentDocument.querySelector("h1")'
    : 'document.querySelector("h1")'
  if (kind !== 'design') await until(kind + ' loaded', () => inspect(title + '?.textContent.includes(' + json(expected) + ')'))
  if (replacement || kind === 'design') {
    const editable = kind === 'design' ? title + '?.isContentEditable' : 'document.activeElement.isContentEditable'
    // The canvas selects nested layers in order (artboard, element, then text).
    for (let depth = 0; depth < (kind === 'design' ? 4 : 1); depth++) {
      const target = await point()
      await click(shell, { x: origin.x + target.x, y: origin.y + target.y }, 2)
      if (kind !== 'design') break
      await delay(550)
      if (await inspect(editable)) break
    }
    await until(kind + ' editing', () => inspect(editable))
  }
  assert.ok(await inspect(title + '?.textContent.includes(' + json(expected) + ')'), kind + ' title: ' + expected)
  if (!replacement) return
  const select = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }
  await shell.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...select, commands: ['selectAll'] })
  await shell.send('Input.dispatchKeyEvent', { type: 'keyUp', ...select })
  await shell.send('Input.insertText', { text: replacement })
  for (const type of ['keyDown', 'keyUp']) {
    await shell.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
}

async function quitAndRestart({ child, userDataDir, launchApp, waitForTarget, port }, id) {
  // Ask only this test instance to quit through AppKit, as Cmd+Q does.
  assert.equal(child.exitCode, null)
  const command = execFileSync('/bin/ps', ['-p', String(child.pid), '-o', 'command='], { encoding: 'utf8' })
  assert.ok(command.includes('--user-data-dir=' + userDataDir))
  execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}).terminate`])
  await until('quit', () => child.exitCode !== null || child.signalCode !== null)
  assert.equal(child.exitCode, 0)
  const restarted = launchApp()
  const { page } = await waitForTarget(port, () => restarted)
  const client = connectCdp(page.webSocketDebuggerUrl)
  try {
    const editors = await rendererEvaluator(client)(`window.scry.editorList(${json(id)})`)
    assert.equal(editors.length, 3)
  } finally { client.close() }
}

export async function exerciseOpenArtifacts(context) {
  const { evaluate, cdp, port, canonicalWorkspace: workspace, userDataDir } = context
  const evidence = mkdtempSync(join(tmpdir(), 'scry-edit-'))
  const targets = () => fetch('http://127.0.0.1:' + port + '/json/list').then(response => response.json())
  const press = async (selector, text = '') => {
    const point = await evaluate(`(${nativeUiPointer.toString()})(${json(selector)}, ${json({ text, timeoutMs: 12_000, scroll: true })})`)
    await click(cdp, point)
  }
  const project = '.sb-proj-toggle:has(+ .sb-proj-head[data-project-path=' + json(workspace) + '])'
  await until('workspace', () => evaluate('!!document.querySelector(' + json(project) + ')'))
  if (!await evaluate('document.querySelector(' + json(project) + ').getAttribute("aria-expanded") === "true"')) await press(project)
  const { id } = await evaluate(`window.scry.conversations.create(${json(workspace)})`)
  await press('.sidebar [data-conversation-id=' + json(id) + ']')
  await until('conversation', () => evaluate(`document.querySelector('.conversation-chat')?.dataset.conversationId === ${json(id)}`))
  if (await evaluate(`!!document.querySelector('[aria-label="右侧工作区"][aria-pressed="false"]')`)) await press('[aria-label="右侧工作区"]')
  const panel = '#right-surface-pane [data-session-surface-current="true"] '
  await press(panel + '[aria-label="添加 Surface"]')
  await press('.surface-menu .menu-item', 'Artifacts')
  await press(panel + '[aria-label="最大化右侧工作区"]')
  const projects = join(userDataDir, 'open-artifacts/projects', id)
  for (const [kind, label, revised] of [['design', '设计稿', 'Design review'], ['docs', '文档', 'Product brief'], ['slides', '幻灯片', 'Launch plan']]) {
    const title = 'Scry ' + kind
    await press('.artifact-toolbar [aria-label="新建作品"]')
    await press('[role="menuitem"]', '新建' + label)
    await press('input[aria-label="作品名称"]')
    await cdp.send('Input.insertText', { text: title })
    await press('.project-dialog button', '创建并打开')
    for (const reopen of [false, true]) {
      if (reopen) await press('.artifact-document button', title)
      const editor = await until(kind + ' iframe', async () => {
        const error = await evaluate(`document.querySelector('.project-dialog [role=alert], .artifacts [role=alert]')?.innerText`)
        if (error) throw new Error(error)
        return (await targets()).find(t => t.type === 'iframe' && t.url.startsWith('http://' + kind + '.type.localhost:'))
      })
      const artifact = new URL(editor.url).searchParams.get('open_artifacts_id')
      assert.ok(artifact)
      const page = (await targets()).find(t => t.type === 'page' && t.url && new URL(t.url).pathname === '/a/' + artifact)
      assert.ok(page, 'Open Artifacts shell')
      const shell = connectCdp(page.webSocketDebuggerUrl)
      const frame = connectCdp(editor.webSocketDebuggerUrl)
      try {
        for (const view of [shell, frame]) {
          assert.deepEqual(await rendererEvaluator(view)('[typeof window.scry, typeof require, typeof process]'),
            ['undefined', 'undefined', 'undefined'])
        }
        await editHeading(shell, frame, kind, reopen ? revised : title, reopen ? null : revised)
        const folder = readdirSync(projects, { withFileTypes: true })
          .find(entry => entry.isDirectory() && JSON.parse(readFileSync(join(projects, entry.name, '.artifact.json'), 'utf8')).id === artifact)
        assert.ok(folder)
        await until(kind + ' save', () => saved(join(projects, folder.name), kind, revised))
        await captureEditor(shell, join(evidence, kind + (reopen ? '-reopened' : '-edited') + '.png'))
        if (kind === 'slides' && reopen) {
          assert.equal((await evaluate(`window.scry.editorList(${json(id)})`)).length, 3)
          const other = await evaluate(`window.scry.conversations.create(${json(workspace)})`)
          assert.deepEqual(await evaluate(`window.scry.editorList(${json(other.id)})`), [])
        }
        if (kind === 'slides' && reopen && process.platform === 'darwin') {
          const lastEdit = 'Last change before quit'
          await editHeading(shell, frame, kind, revised, lastEdit)
          await quitAndRestart(context, id)
          assert.ok(!existsSync(join(userDataDir, 'open-artifacts/state/daemon.json')), 'editor service stopped')
          assert.ok(saved(join(projects, folder.name), kind, lastEdit), 'last edit survived immediate quit')
          console.log(json({ kind, revised, reopened: true, restarted: true, evidence }))
          return
        }
      } catch (error) {
        for (const view of [shell, frame]) {
          console.error(await rendererEvaluator(view)(`({
            visibility: document.visibilityState, ready: document.readyState, width: innerWidth,
            body: document.body?.innerText.slice(0, 240), frames: document.querySelectorAll('iframe').length
          })`).catch(() => 'closed'))
        }
        throw error
      } finally {
        shell.close()
        frame.close()
      }
      await press('[aria-label="关闭编辑器"]')
      await until(kind + ' close', async () => !(await targets()).some(t => t.id === page.id))
    }
    console.log(json({ kind, revised, reopened: true, evidence }))
  }
}
