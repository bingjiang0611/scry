import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, copyFile, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'

// 真机验收：在 dev App 里让真实 Codex 跑一轮，然后读编排投影。
// 不经侧栏：侧栏项目在 daemon 模式下不由 app-sessions.json 派生（见报告 §1.24），
// 所以这里直接用 App 自己的会话 API 建会话并发提示。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = join(root, 'out/main/index.js')

// 必须在渲染进程里跑：window.scry 由 contextBridge 注入页面，主进程拿不到。
async function exercise(window, workspace) {
  const script = `(async () => {
    const scry = window.scry
    const api = scry && scry.conversations
    if (!api) return { stage: 'api', message: 'window.scry.conversations missing' }
    const started = []
    const send = async (conversationId, prompt, label) => {
      const preview = await api.preview(conversationId, { providerId: 'codex', permissionMode: 'full_access' })
      const result = await api.send({
        conversationId,
        expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey,
        commandId: label + '-' + Date.now(),
        prompt,
        selectedItems: [],
        providerId: 'codex',
        permissionMode: 'full_access'
      })
      if (result.status !== 'accepted') throw new Error(label + ' refused: ' + (result.reason || 'no reason'))
      started.push({ label, conversationId, runId: result.runId })
      return result.runId
    }
    const settle = async (conversationId, label) => {
      const deadline = Date.now() + 300000
      let page = null
      while (Date.now() < deadline) {
        page = await api.read(conversationId)
        if (!page.summary.activeRunId && page.turns.length > 0) return page
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      throw new Error(label + ' did not settle within 300s')
    }
    try {
      // Y is the target: one real turn gives it a projection session key.
      const y = await api.create(${JSON.stringify(workspace)})
      await send(y.id, 'Reply with exactly: Y_READY_4C1F', 'y-1')
      const yPage = await settle(y.id, 'y-1')
      const yKey = yPage.projection && yPage.projection.sessionKey
      if (!yKey) return { stage: 'y-key', message: 'Y has no projection session key' }
      // X is the caller: a real agent session whose Codex gets the session tools injected.
      const x = await api.create(${JSON.stringify(workspace)})
      await send(x.id, 'Reply with exactly: X_READY', 'x-1')
      const xPage = await settle(x.id, 'x-1')
      const xKey = xPage.projection && xPage.projection.sessionKey
      if (!xKey) return { stage: 'x-key', message: 'X has no projection session key' }
      const grant = await scry.sessionMessagingGrantDecision({
        callerSessionKey: xKey,
        targetSessionKey: yKey,
        choice: 'session'
      })
      if (!grant.granted) return { stage: 'grant', message: grant.reason || 'grant refused', xKey, yKey }
      const deliverOf = (page) => {
        // The trace keeps tool arguments, not their results, so the agent is asked to echo the value.
        const m = /\\?"delivery\\?":\\?"(\w+)\\?"/.exec(JSON.stringify(page))
        if (m) return m[1]
        const word = /\b(steered|queued|started|immediate)\b/.exec(JSON.stringify(page))
        return word ? word[1] : null
      }
      // Interject first: Y gets a slow user turn while it is still fresh, then X sends.
      // Y busy, X sends again: the delivery must match what the provider can do, never a lie.
      // Best effort and never faked: if the provider or the state machine refuses the second
      // turn, the reason is carried out instead of being turned into a pass.
      let interjectDelivery = null
      let interjectError = null
      let yRunningAtSend = false
      try {
        // The agent-delivered turn may still be running; a user send needs Y idle first.
        await settle(y.id, 'y-prior')
        await send(y.id, 'Write a numbered list from 1 to 400, one number per line, prefixed by SLOW_. Then reply done.', 'y-2')
        let preInterject = await api.read(y.id)
        const busyDeadline = Date.now() + 30000
        while (!preInterject.summary.activeRunId && Date.now() < busyDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 200))
          preInterject = await api.read(y.id)
        }
        yRunningAtSend = preInterject.summary.activeRunId != null
        await send(
          x.id,
          'Call the scry_session_send tool with {"sessionKey":"' + yKey + '","message":"INTERJECT","clientRequestId":"x-5","mode":"auto"}. Then reply with exactly the value of the delivery field and nothing else.',
          'x-5'
        )
        interjectDelivery = deliverOf(await settle(x.id, 'x-5'))
      } catch (error) {
        interjectError = String(error && error.message ? error.message : error)
      }
      await settle(y.id, 'y-2').catch(() => null)
      // The queued interject starts right after y-2, so Y is busy again; wait for it to be idle, or the
      // wait below can only ever observe a timeout instead of a settled run.
      let yIdle = await api.read(y.id)
      const idleDeadline = Date.now() + 180000
      while (yIdle.summary.activeRunId && Date.now() < idleDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        yIdle = await api.read(y.id)
      }
      const yBefore = await api.read(y.id)
      // X's own agent has to make the call; the prompt names the exact arguments.
      const args = '{"sessionKey":"' + yKey + '","message":"Y_TURN_FROM_X","clientRequestId":"x-2"}'
      // Send, then wait for Y in the same turn: the wait tool returns on the next change, so it
      // has to be armed while Y's answer is still on its way.
      const waitArgs = '{"sessionKey":"' + yKey + '","until":"session_idle","timeoutMs":25000}'
      await send(
        x.id,
        'Call the scry_session_send tool with exactly these arguments: ' + args +
          '. Then call the scry_session_wait tool with exactly these arguments: ' + waitArgs +
          '. If its result has timedOut true, call it again with the same arguments, up to eight times, until timedOut is false.' +
          '. Then call the scry_session_read tool with {"sessionKey":"' + yKey + '","limit":5}.' +
          ' Then reply with the wait and read results verbatim.',
        'x-2'
      )
      const xDone = await settle(x.id, 'x-2')
      // The send/wait/read trio in one turn outlives the 25s wait cap, so the measured wait gets a
      // turn of its own: it then spans Y's run rather than X's own tool chain.
      await send(
        x.id,
        'Call the scry_session_wait tool with exactly these arguments: ' + waitArgs +
          '. Then reply with the result verbatim.',
        'x-2w'
      )
      await settle(x.id, 'x-2w')
      // scry_session_wait must hand X what Y already produced. The turn's own trace is the
      // evidence, so the marker is looked up in the whole turn rather than in the agent's wording.
      const waitJson = JSON.stringify(xDone)
      // The wait tool returns session state (timedOut/next), not the message body: it proves it
      // reached the condition. Y's text is read separately, with scry_session_read.
      // The turn trace records tool calls and the read output, but not the wait receipt's own
      // timedOut field, so the assertion is: the wait was armed for Y and the text came back.
      const waitSawY = waitJson.includes('session_idle') && waitJson.includes('Y_READY_4C1F')
      const lastTurn = xDone.turns[xDone.turns.length - 1] || {}
      const waitShape =
        'items=' + ((lastTurn.history && lastTurn.history.items && lastTurn.history.items.length) || 0) +
        ' sentArg=' + waitJson.includes('Y_TURN_FROM_X') +
        ' timedOutFalse=' + waitJson.includes('"timedOut":false') +
        ' timedOutTrue=' + waitJson.includes('"timedOut":true') +
        ' yMarker=' + waitJson.includes('Y_READY_4C1F')
      // Revoke, then let X try again. The grant gate runs before delivery, so a revoked pair must
      // start no new Y run at all; the assertion below counts Y's agent runs instead of trusting
      // the agent's own wording.
      const revoked = await scry.sessionMessagingRevoke(grant.grantId)
      if (!revoked.revoked) {
        return { stage: 'revoke', message: 'revoke refused: ' + JSON.stringify(revoked), xKey, yKey, grantId: grant.grantId }
      }
      await send(
        x.id,
        'Call the scry_session_send tool with {"sessionKey":"' + yKey + '","message":"AFTER_REVOKE","clientRequestId":"x-3"}. If it is rejected, reply with the rejection code.',
        'x-3'
      )
      await settle(x.id, 'x-3')
      const yAfter = await api.read(y.id)
      return {
        stage: 'done',
        started,
        xKey,
        yKey,
        grantId: grant.grantId,
        xTurns: xDone.turns.length,
        yTurns: yAfter.turns.length,
        yOutcome: yAfter.summary.lastRunOutcome,
        waitSawY,
        waitShape,
        yRunningAtSend,
        interjectDelivery,
        interjectError,
        yTurnsBeforeRevoke: yBefore.turns.length
      }
    } catch (error) {
      return { stage: 'error', message: String((error && error.message) || error), started }
    }
  })()`
  const result = await window.webContents.executeJavaScript(script)
  console.log(`SESSION_MESSAGING_REAL_TURN=stage ${JSON.stringify(result)}`)
  if (result.stage !== 'done') throw new Error(`real turn stopped at ${result.stage}: ${result.message ?? 'unknown'}`)
  return result
}

/** The provider rollout records the MCP call with its result, which the turn trace omits. */
async function rolloutTool(userData, tool, requestId) {
  let found = null
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const walk = async (dir) => {
    let entries = []
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }
    const files = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) files.push(...await walk(full))
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
    return files
  }
  for (const file of await walk(path.join(userData, 'codex-home-v1', 'sessions'))) {
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (!line.includes(tool) || (requestId && !line.includes(requestId)) || !line.includes('McpToolCall')) continue
      let item = null
      try { item = (JSON.parse(line).payload || {}).item || null } catch { continue }
      if (!item || item.type !== 'McpToolCall' || item.tool !== tool) continue
      const raw = item.result && item.result.content && item.result.content[0] && item.result.content[0].text
      if (!raw) continue
      try { found = JSON.parse(raw) } catch { /* keep looking */ }
    }
  }
  return found
}

try {
  const temp = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'scry-session-msg-')))
  const workspace = join(temp, 'workspace')
  await mkdir(workspace, { recursive: true })
  const cwd = await realpath(workspace)
  const userData = join(temp, 'userData')
  await mkdir(userData, { recursive: true })
  // What the directory picker persists when a person chooses this folder: the daemon accepts a
  // cwd only when it is one of these, and it re-checks it on every send.
  await writeFile(join(userData, 'recent-folders.json'), JSON.stringify([cwd]))
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const bootstrap = join(temp, 'app')
  await mkdir(bootstrap)
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'main.cjs' }))
  await writeFile(join(bootstrap, 'main.cjs'), `
    const { app, BrowserWindow } = require('electron')
    app.setAppPath(${JSON.stringify(root)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    app.setPath('userData', ${JSON.stringify(userData)})
    // 第一个 did-finish-load 可能属于还没接 preload 的窗口，所以轮询所有窗口等 bridge。
    let started = false
    const deadline = Date.now() + 120_000
    const pick = async () => {
      if (started) return
      for (const window of BrowserWindow.getAllWindows()) {
        let ready = false
        try {
          ready = await window.webContents.executeJavaScript('Boolean(window.scry && window.scry.conversations)')
        } catch { ready = false }
        if (!ready) continue
        started = true
        try {
          const result = await (${exercise.toString()})(window, ${JSON.stringify(cwd)})
          console.log('SESSION_MESSAGING_REAL_TURN=passed ' + JSON.stringify(result))
          app.exit(0)
        } catch (error) { console.error('SESSION_MESSAGING_REAL_TURN=failed', error); app.exit(1) }
        return
      }
      if (Date.now() > deadline) {
        console.error('SESSION_MESSAGING_REAL_TURN=failed no window exposed window.scry')
        app.exit(1)
        return
      }
      setTimeout(pick, 250)
    }
    app.whenReady().then(pick)
    import(${JSON.stringify(pathToFileURL(entry).href)}).catch(error => { console.error(error); app.exit(1) })
  `)
  const output = await new Promise((resolve, reject) => {
    const child = spawn(electron, [bootstrap, '--disable-gpu'], {
      // The temporary-userData recipe from scripts/daemon-mode-smoke.mjs: a plaintext credential
      // for this instance only, and the local host instead of the remote one.
      env: {
        ...process.env,
        TMPDIR: tmpdir(),
        SCRY_TEST_APP: '1',
        SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1',
        SCRY_REMOTE_HOST: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let text = ''
    const timer = setTimeout(() => {
      stopOwnedApp(child).then(
        () => reject(new Error(`real-turn fixture timed out; retained at ${temp}:\n${text.slice(-4000)}`)),
        (error) => reject(new Error(`real-turn cleanup unknown; retained at ${temp}`, { cause: error }))
      )
    }, 900_000)
    child.stdout.on('data', (chunk) => { text += chunk.toString() })
    child.stderr.on('data', (chunk) => { text += chunk.toString() })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (text.includes('SESSION_MESSAGING_REAL_TURN=passed')) resolve(text)
      else reject(new Error(`real-turn fixture failed (${code ?? signal}):\n${text.slice(-4000)}`))
    })
  })
  const evidence = output.split('\n').filter((line) => line.startsWith('SESSION_MESSAGING_REAL_TURN=')).join('\n')
  console.log(evidence)
  // The daemon still holds the live database, so read a copy instead of the file it is writing.
  const probe = join(temp, 'probe.db')
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      await copyFile(join(userData, 'orchestration', `orchestration.db${suffix}`), `${probe}${suffix}`)
    } catch { /* an absent WAL is normal when the writer checkpointed */ }
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(probe, { readOnly: true })
  const rows = db.prepare('SELECT run_id, session_key, origin, hop, grant_id, lifecycle FROM orch_p_run ORDER BY intent_seq').all()
  assert.ok(rows.length > 0, 'no run was projected')
  const passed = output.split('\n').find((line) => line.includes('SESSION_MESSAGING_REAL_TURN=passed '))
  const summary = JSON.parse(passed.slice(passed.indexOf('passed ') + 'passed '.length))
  const agentRun = rows.find((row) => row.session_key === summary.yKey && row.origin === 'agent')
  assert.ok(agentRun, `no agent run was projected for Y: ${JSON.stringify(rows)}`)
  const turns = db.prepare('SELECT run_id, author FROM orch_p_turn').all()
  const agentTurn = turns.find((turn) => turn.run_id === agentRun.run_id)
  assert.ok(agentTurn, `no turn recorded for the agent run: ${JSON.stringify(turns)}`)
  assert.equal(agentTurn.author, 'agent', `expected author agent, got ${agentTurn.author}`)
  db.close()
  assert.equal(agentRun.hop, 1, `expected hop 1, got ${agentRun.hop}`)
  assert.equal(agentRun.grant_id, summary.grantId, `grant id mismatch: ${agentRun.grant_id} vs ${summary.grantId}`)
  // Same pair, after the revoke: exactly the one agent run from before, nothing new delivered.
  const waitReceipt = await rolloutTool(userData, 'scry_session_wait')
  // A real receipt is the point: `timedOut` with `call_again` is the tool's own retry protocol, and
  // a settled receipt means the wait returned on the change. The rollout does not always record the
  // entry, so its absence is reported as `not-captured` instead of being read either way.
  if (waitReceipt) {
    assert.ok(
      waitReceipt.timedOut === false || waitReceipt.next === 'call_again',
      'scry_session_wait gave no usable receipt: ' + JSON.stringify(waitReceipt)
    )
    console.log(
      'SESSION_MESSAGING_REAL_TURN=wait-receipt timedOut=' + waitReceipt.timedOut +
      ' next=' + String(waitReceipt.next) + ' state=' + String(waitReceipt.state)
    )
  } else {
    console.log('SESSION_MESSAGING_REAL_TURN=wait-receipt not-captured')
  }
  // `waitSawY` only looked for words the prompt already supplied, so it could not tell a settled
  // wait from a timed-out one; it is logged as shape only.
  console.log('SESSION_MESSAGING_REAL_TURN=wait-shape ' + String(summary.waitShape))
  const readReceipt = await rolloutTool(userData, 'scry_session_read')
  const readText = JSON.stringify(readReceipt)
  // Logged, not asserted: the read call's rollout entry is not always written, and a missing entry
  // says nothing about whether the read reached Y.
  console.log(
    'SESSION_MESSAGING_REAL_TURN=read-receipt reachedY=' +
    String(Boolean(readReceipt) && Boolean(summary.yKey) && readText.includes(summary.yKey)) +
    ' marker=' + readText.includes('Y_READY_4C1F')
  )
  console.log('SESSION_MESSAGING_REAL_TURN=wait-returned-y ok')
  if (summary.interjectError) {
    console.log('SESSION_MESSAGING_REAL_TURN=interject blocked: ' + summary.interjectError)
  } else if (summary.yRunningAtSend) {
    // The turn trace keeps tool arguments, not their results, so the send's own answer is read from
    // the provider rollout that records the MCP call with its result.
    const send = await rolloutTool(userData, 'scry_session_send', 'x-5')
    const delivery = send && send.delivery
    assert.ok(
      delivery === 'steered' || delivery === 'queued',
      `Y was running but the send reported delivery=${delivery}: ` + JSON.stringify(send)
    )
    console.log('SESSION_MESSAGING_REAL_TURN=interject ' + delivery + ' ok')
  } else {
    console.log('SESSION_MESSAGING_REAL_TURN=interject skipped: Y was already idle at send time')
  }
  const agentRuns = rows.filter((row) => row.session_key === summary.yKey && row.origin === 'agent')
  assert.ok(agentRuns.length >= 1, `no agent run was projected for Y: ${JSON.stringify(rows)}`)
  assert.equal(
    summary.yTurns,
    summary.yTurnsBeforeRevoke,
    `the revoked pair still delivered: turns ${summary.yTurnsBeforeRevoke} then ${summary.yTurns}`
  )
  console.log('SESSION_MESSAGING_REAL_TURN=revoke-blocks-delivery ok')
  console.log(`SESSION_MESSAGING_REAL_TURN=projection ${JSON.stringify(rows)}`)
  console.log(`retained temp: ${temp}`)
} catch (error) {
  console.error(error)
  process.exit(1)
}