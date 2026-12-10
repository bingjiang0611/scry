import { spawn } from 'node:child_process'
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'
import { stopFixtureDaemon } from './b4v/fixture.mjs'

// 真实 Provider 的会话级恢复验收：run after `npm run build`.
// 与 renderer-crash-recovery-smoke 的差别是这里跑一轮真实 Agent（默认 Provider + 默认模型），
// 证明重载后回到的是这轮对话本身，而不只是工作区。
// 它不在默认 smoke 门禁里：真实轮次会消耗 Provider 额度。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = join(root, 'out/main/index.js')
await access(entry)
// Keep unix socket paths under macOS's 104-byte sun_path limit in default daemon mode.
const temp = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'scry-restore-')))

async function exercise(window, workspace, agentPattern, temp) {
  const assert = require('node:assert/strict')
  const { readFile } = require('node:fs/promises')
  const { join } = require('node:path')
  const contents = window.webContents
  const marker = 'RESTORE_MARKER_7F3A'
  const prompt = `Reply with exactly: ${marker}`
  const secondMarker = 'ROUND2_MARKER_C41D'
  const secondPrompt = `先调用 scry_mcp 提供的工具读取本会话历史，把工具返回内容原样贴出来；如果 scry_mcp 不可用就只写 NO_MCP。最后一行只写：${secondMarker}`
  // 归属证据：daemon 只在真的解析到调用者时写 daemon.mcp-call；认到哪一轮就用这一轮自己的 runId。
  const waitActiveRunId = async (label) => {
    const started = Date.now()
    while (Date.now() - started < 120_000) {
      const run = await contents.executeJavaScript('window.scry.activeRun()')
      if (run?.runId) return run.runId
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    throw new Error(`no active run id while ${label}`)
  }
  const storedSelection = () => contents.executeJavaScript(
    `localStorage.getItem('scry.session-selection.v1')`)
  const withTimeout = (promise, label, ms) => {
    let timer
    return Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms)
      })
    ]).finally(() => clearTimeout(timer))
  }
  const composerState = () => contents.executeJavaScript(`JSON.stringify({
    status: document.getElementById('composer-status')?.innerText ?? null,
    send: document.querySelector('.composer .send')?.outerHTML.slice(0, 400) ?? null,
    controls: document.querySelector('.composer-controls')?.innerText ?? null,
    body: document.body.innerText.slice(0, 1200)
  })`)
  const waitFor = async (source, label, ms = 20_000) => {
    const ok = await withTimeout(contents.executeJavaScript(`new Promise(resolve => {
      const started = performance.now()
      const deadline = ${ms}
      const check = () => {
        let value = false
        try { value = (${source})() } catch { value = false }
        if (value) return resolve(true)
        if (performance.now() - started > deadline) return resolve(false)
        requestAnimationFrame(check)
      }
      check()
    })`), label, ms + 5_000)
    assert.ok(ok, `${label} did not become true`)
  }
  const bodyText = () => contents.executeJavaScript('document.body.innerText')

  await waitFor(() => Boolean(document.querySelector('textarea[aria-label="描述任务"]')), 'composer mount', 30_000)
  // 走真实的“在项目里新建会话”路径：它会绑定工作区并把选择落盘。
  await waitFor(`() => Boolean(document.querySelector('[data-project-path=' + JSON.stringify(${JSON.stringify(workspace)}) + ']'))`,
    'workspace project listed', 30_000)
  const opened = await withTimeout(contents.executeJavaScript(`(() => {
    const head = document.querySelector('[data-project-path=' + JSON.stringify(${JSON.stringify(workspace)}) + ']')
    const row = head?.closest('.sb-proj-row')
    if (!row) return 'no-project-row'
    const button = row.querySelector('.sb-proj-new')
    if (!button) return 'no-new-chat-button'
    button.click()
    return 'clicked'
  })()`), 'open project conversation', 20_000)
  assert.equal(opened, 'clicked', `workspace project row is not usable: ${opened}`)
  await waitFor(`() => JSON.parse(localStorage.getItem('scry.session-selection.v1') || 'null')?.cwd === ${JSON.stringify(workspace)}`,
    'workspace binding persisted')

  // 这台机器上 `claude --version` 被 SIGKILL，codex/pi/opencode 都高于已验证版本线，
  // 只有 qoder 1.1.79 在 supported 区间内；仍然走 Agent picker 的真实选择路径。
  const picked = await contents.executeJavaScript(`(async () => {
    const trigger = document.querySelector('.clipick .clibtn')
    if (!trigger || trigger.disabled) return 'agent picker disabled'
    trigger.click()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const item = [...document.querySelectorAll('.climenu .mitem')].find(node => new RegExp(${JSON.stringify(agentPattern)}, 'i').test(node.innerText))
    if (!item) return 'agent option missing: ' + (document.querySelector('.climenu')?.innerText ?? 'no menu')
    item.click()
    return 'selected:' + item.innerText.trim()
  })()`)
  assert.ok(picked.startsWith('selected:'), `agent selection failed: ${picked}`)

  const typed = await contents.executeJavaScript(`(() => {
    const textarea = document.querySelector('textarea[aria-label="描述任务"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(textarea, ${JSON.stringify(prompt)})
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    return textarea.value
  })()`)
  assert.equal(typed, prompt)
  // 输入非空后发送键才可用；仍不可用说明是本轮的阻断原因，而不是时序。
  await waitFor(() => {
    const button = document.querySelector('.composer .send')
    return Boolean(button) && button.disabled === false
  }, 'composer send enabled', 60_000).catch(async (error) => {
    throw new Error(`${error.message}; composer state: ${await composerState()}`)
  })
  await contents.executeJavaScript(`document.querySelector('.composer .send').click()`)
  // 真实 Provider：提交后输入框应被消费，随后进入运行态。
  await waitFor(`() => document.querySelector('textarea[aria-label="描述任务"]').value === ''`, 'send consumed')
  await waitFor(() => document.body.innerText.includes('运行中'), 'run started', 120_000)
  const runId1 = await waitActiveRunId('round one runs')
  // 一轮真实回合结束：运行态消失且转写里出现本轮提示词。
  await waitFor(`() => !document.body.innerText.includes('运行中')`, 'run finished', 300_000)
  const transcript = () => contents.executeJavaScript(
    `document.querySelector('.chat-transcript')?.innerText ?? ''`)
  const emptyState = '发出第一条消息后，回复和执行记录会出现在这里。'
  const afterRun = await bodyText()
  assert.ok(afterRun.includes(marker), `finished turn is not visible in the transcript:\n${afterRun.slice(-2000)}`)
  const transcriptBefore = await transcript()
  // 空态文案只出现在“新建会话”页；它消失才说明停在对话里，而不是停在空转写。
  assert.ok(!transcriptBefore.includes(emptyState), `run did not leave the new-conversation page:\n${transcriptBefore}`)
  assert.doesNotMatch(await transcript(), /process exited with code \d+/i,
    'round one ended in a provider process failure instead of a real reply')
  const storedAfter1 = await storedSelection()
  const activeRun1 = await contents.executeJavaScript('window.scry.activeRun()')
  console.log(`AFTER_ROUND_ONE ${JSON.stringify({ storedSelection: storedAfter1, activeRun: activeRun1 })}`)

  const typedSecond = await contents.executeJavaScript(`(() => {
    const textarea = document.querySelector('textarea[aria-label="描述任务"]')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(textarea, ${JSON.stringify(secondPrompt)})
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    return textarea.value
  })()`)
  assert.equal(typedSecond, secondPrompt)
  await waitFor(`() => { const b = document.querySelector('.composer .send'); return Boolean(b) && b.disabled === false }`,
    'composer send enabled for round two', 60_000)
  await contents.executeJavaScript(`document.querySelector('.composer .send').click()`)
  await waitFor(() => document.body.innerText.includes('运行中'), 'round two started', 120_000)
  const runId2 = await waitActiveRunId('round two runs')
  await waitFor(`() => !document.body.innerText.includes('运行中')`, 'round two finished', 300_000)
  const afterRound2 = await bodyText()
  assert.ok(afterRound2.includes(secondMarker),
    `round two turn is not visible in the transcript:\n${afterRound2.slice(-2000)}`)
  const transcriptAfter2 = await transcript()
  // 提示词让模型在 scry_mcp 不可用时只写 NO_MCP；而提示词本身也含这四个字，
  // 所以只能查“独立成行”的 NO_MCP，查全文会永远为真。
  assert.ok(!transcriptAfter2.split('\n').some(line => line.trim() === 'NO_MCP'),
    'round two reported scry_mcp unavailable')
  assert.doesNotMatch(transcriptAfter2, /process exited with code \d+/i,
    'round two ended in a provider process failure instead of a real reply')
  assert.notEqual(runId2, runId1, 'round two reused the first turn run id; it did not start a new run')
  // 服务端归属行是权威证据：daemon 只在真的解析到调用者时写它，且记的是这一轮自己的 runId。
  const daemonLog = await readFile(join(temp, 'userData', 'logs', 'daemon.log'), 'utf8').catch(() => '')
  const calls = [...daemonLog.matchAll(/daemon\.mcp-call run=(\S+)/g)].map(match => match[1])
  const roundTwoCalls = calls.filter(id => id === runId2).length
  assert.ok(roundTwoCalls > 0,
    `round two never reached scry_mcp: daemon attributed no call to ${runId2}; runIds=${JSON.stringify([...new Set(calls)])}`)
  const storedAfter2 = await storedSelection()
  console.log(`AFTER_ROUND_TWO ${JSON.stringify({ storedSelection: storedAfter2, runId1, runId2, roundTwoCalls })}`)
  console.log(`SESSION_RESTORE_SMOKE=passed ${JSON.stringify({
    runId1,
    runId2,
    roundTwoCalls,
    roundOneVisible: transcriptAfter2.includes(marker),
    roundTwoVisible: transcriptAfter2.includes(secondMarker),
    transcriptTail: transcriptAfter2.slice(-800)
  })}`)
}

try {
  const workspace = join(temp, 'session-restore-workspace')
  await mkdir(workspace)
  await mkdir(join(temp, 'userData'), { recursive: true })
  // 恢复要经过已有的工作目录授权：先登记成已知项目，测到的是恢复行为而不是授权边界。
  await writeFile(join(temp, 'userData', 'recent-folders.json'), JSON.stringify([workspace]))
  await writeFile(join(temp, 'userData', 'projects.json'), JSON.stringify([{ cwd: workspace, lastOpenedAt: Date.now() }]))
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const bootstrap = join(temp, 'app')
  await mkdir(bootstrap)
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'main.cjs' }))
  await writeFile(join(bootstrap, 'main.cjs'), `
    const { app } = require('electron')
    app.setAppPath(${JSON.stringify(root)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    app.setPath('userData', ${JSON.stringify(join(temp, 'userData'))})
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', async () => {
        try {
          await (${exercise.toString()})(window, ${JSON.stringify(workspace)}, ${JSON.stringify(process.env.SCRY_SMOKE_AGENT ?? 'qoder')}, ${JSON.stringify(temp)})
          app.exit(0)
        } catch (error) { console.error(error); app.exit(1) }
      })
    })
    import(${JSON.stringify(pathToFileURL(entry).href)}).catch(error => { console.error(error); app.exit(1) })
  `)
  await new Promise((resolve, reject) => {
    // HOME 必须保留真实值：Provider CLI 的登录态在用户主目录里，换成临时目录就不是真实轮次了。
    const child = spawn(electron, [bootstrap, '--disable-gpu'], {
      env: {
        ...process.env,
        TMPDIR: tmpdir(),
        SCRY_TEST_APP: '1',
        SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1',
        SCRY_REMOTE_HOST: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    let cleanup
    const timer = setTimeout(() => {
      cleanup = stopOwnedApp(child).then(
        () => reject(new Error(`Session restore fixture timed out; retained at ${temp}:\n${output.slice(-8000)}`)),
        error => reject(new Error(`Session restore fixture cleanup unknown; retained at ${temp}`, { cause: error }))
      )
    }, 600_000)
    child.stdout.on('data', (chunk) => { output += chunk.toString() })
    child.stderr.on('data', (chunk) => { output += chunk.toString() })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', async (code, signal) => {
      clearTimeout(timer)
      if (cleanup) return
      // 证据：完整输出落盘，daemon 的归属日志行随成功一并打印。断言未放宽。
      await writeFile(join(temp, 'fixture-output.log'), output).catch(() => undefined)
      if (code !== 0 || !output.includes('SESSION_RESTORE_SMOKE=passed')) {
        reject(new Error(`Session restore fixture failed (${code ?? signal}):\n${output.slice(-8000)}`))
      } else {
        const evidence = output.split('\n').filter(line => line.startsWith('SESSION_RESTORE_SMOKE=') || line.startsWith('stored selection') || line.includes('daemon.mcp') || line.startsWith('AFTER_ROUND')).join('\n')
        console.log(`Session-level provider restore: real turn restored after renderer crash\n${evidence}`)
        resolve()
      }
    })
  })
} catch (error) {
  await stopFixtureDaemon({ daemonState: join(temp, 'userData', 'daemon') }).catch(() => {})
  console.error(`Session restore fixture retained: ${temp}`)
  throw error
}
await stopFixtureDaemon({ daemonState: join(temp, 'userData', 'daemon') })
console.log(`TEMP_DIR=${temp}`)
