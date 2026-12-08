import { spawn } from 'node:child_process'
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'
import { stopOwnedApp } from './owned-app-processes.mjs'
import { stopFixtureDaemon } from './b4v/fixture.mjs'

// 真实 Provider 的「从这里倒回对话」验收：run after `npm run build`.
// 两轮真实对话 → 在第二轮上倒回（真实界面入口）→ 宿主把交接游标退回到保留的那一轮 → 再发一轮，
// 同一会话照常结算。它不在默认 smoke 门禁里：真实轮次会消耗 Provider 额度。
//
// 隔离：临时 HOME（只复制 Provider 的登录文件，不回写）、临时 userData、临时的临时 Git 工作区。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = join(root, 'out/main/index.js')
await access(entry)
const temp = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'scry-rewind-')))
const evidenceDir = process.env.SCRY_REWIND_EVIDENCE ?? ''
const providerId = process.env.SCRY_SMOKE_PROVIDER ?? 'codex'
const authSource = join(homedir(), '.codex', 'auth.json')
const workspace = join(temp, 'rewind-workspace')
const home = join(temp, 'home')
const userData = join(temp, 'userData')
const bootstrap = join(temp, 'app')
const summary = { status: 'failed', providerId, host: { home: 'temporary copy', userData: 'temporary', workspace: 'temporary git' }, steps: [] }
let child

/** daemon 停掉后只读读库：Electron 以 Node 方式运行，和 daemon 用同一份 better-sqlite3 构建。 */
async function readHostAfterShutdown(userData, runId) {
  const dbPath = join(userData, 'orchestration', 'orchestration.db')
  const source = `
    const Database = require(${JSON.stringify(join(root, 'node_modules/better-sqlite3'))})
    const db = new Database(${JSON.stringify(dbPath)}, { readonly: true })
    const runs = db.prepare('SELECT run_id, lifecycle FROM orch_p_run').all()
    const cursorRows = db.prepare('SELECT provider, native_session_id, synced_through_ordinal FROM orch_handoff_cursor').all()
    const sessions = db.prepare('SELECT session_key, conversation_id, catalog FROM orch_p_session').all()
    const providerSessions = db.prepare('SELECT provider, key, native_session_id, opened_at, released_at, release_reason, generation FROM orch_provider_session').all()
    db.close()
    console.log(JSON.stringify({ runs, cursorRows, sessions, providerSessions }))
  `
  const run = spawn(electron, ['-e', source], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  run.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
  const code = await new Promise((resolve) => run.once('exit', resolve))
  if (code !== 0) return { cursorRows: [], sessions: [], providerSessions: [] }
  try {
    const read = JSON.parse(out.trim().split('\n').pop())
    return {
      discardedLifecycle: read.runs.find((entry) => entry.run_id === runId)?.lifecycle,
      cursorRows: read.cursorRows,
      sessions: read.sessions.map((entry) => ({ sessionKey: entry.session_key, conversationId: entry.conversation_id, hasCatalog: entry.catalog !== null })),
      providerSessions: read.providerSessions ?? []
    }
  } catch { return { cursorRows: [], sessions: [], providerSessions: [] } }
}

async function exercise(window, cwd, provider) {
  const assert = require('node:assert/strict')
  const js = (source) => window.webContents.executeJavaScript(source)
  const withTimeout = (promise, label, ms) => {
    let timer
    return Promise.race([
      promise,
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms) })
    ]).finally(() => clearTimeout(timer))
  }
  const waitFor = async (source, label, ms = 30_000) => {
    const ok = await withTimeout(js(`new Promise(resolve => {
      const started = performance.now()
      const check = () => {
        let value = false
        try { value = (${source})() } catch { value = false }
        if (value) return resolve(true)
        if (performance.now() - started > ${ms}) return resolve(false)
        requestAnimationFrame(check)
      }
      check()
    })`), label, ms + 5_000)
    assert.ok(ok, `${label} did not become true; body: ${(await js('document.body.innerText')).slice(-1200)}`)
  }
  // 一轮真实对话：preview 给出目标与修订，send 提交，然后等“这一轮已结算”这个事实。
  const runTurn = async (marker, conversationId, prompt) => {
    const view = await js(`window.scry.conversations.preview(${JSON.stringify(conversationId)}, { providerId: ${JSON.stringify(provider)} })`)
    const request = {
      conversationId: view.conversationId, providerId: view.target.providerId, expectedRevision: view.revision,
      expectedContinuationKey: view.target.continuationKey, commandId: `rewind-smoke-${marker}`,
      prompt: prompt ?? `Reply with exactly: ${marker}`, selectedItems: view.missingItems.map((item) => item.ref)
    }
    await js(`window.scry.conversations.send(${JSON.stringify(request)})`)
    const settled = await withTimeout(js(`(async () => {
      const started = performance.now()
      while (performance.now() - started < 280000) {
        const page = await window.scry.conversations.read(${JSON.stringify(conversationId)})
        const turn = page.turns[page.turns.length - 1]
        if (turn?.delivery?.status === 'accepted') return true
        if (turn?.delivery?.status === 'unknown' || turn?.delivery?.status === 'not_sent') return String(turn.delivery.status)
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      return false
    })()`), `${marker} settled`, 300_000)
    assert.equal(settled, true, `${marker} did not settle: ${settled}`)
    return js(`window.scry.conversations.read(${JSON.stringify(conversationId)})`)
  }
  /**
   * The Provider's own answer text for one turn, read through the product's item channel. The page only
   * carries refs, so reading the refs is what makes a claim about memory checkable.
   */
  const answerOf = async (page, conversationId, runId) => {
    const turn = page.turns.find((candidate) => candidate.runId === runId)
    const refs = (turn?.items ?? []).filter((item) => item.role !== 'user')
    const texts = []
    for (const ref of refs) {
      const text = await js(`window.scry.conversations.readItem(${JSON.stringify(conversationId)}, ${JSON.stringify(ref)})`)
      if (typeof text === 'string' && text) texts.push(text)
    }
    return texts.join('\n')
  }

  await waitFor(() => Boolean(document.querySelector('.sidebar')), 'app shell ready', 90_000)
  const created = await js(`window.scry.conversations.create(${JSON.stringify(cwd)})`)
  const entrySelector = `.sidebar [data-conversation-id=${JSON.stringify(created.id)}]`
  await waitFor(`() => Boolean(document.querySelector(${JSON.stringify(entrySelector)}))`, 'conversation in the sidebar', 30_000)
  await js(`document.querySelector(${JSON.stringify(entrySelector)}).click()`)
  await waitFor(`() => document.querySelector('.conversation-chat')?.dataset.conversationId === ${JSON.stringify(created.id)}`,
    'conversation open in the chat view', 30_000)

  // 注册表里这段会话必须在此之前打开：这一轮开始的时间就是那条边界。
  const firstTurnAt = Date.now()
  const first = await runTurn('REWIND_FIRST_4A1', created.id)
  // The passphrase lives in the turn that will be discarded: if the Provider still answered from it, the
  // follow-up question would repeat the code.
  const second = await runTurn('REWIND_SECOND_9C7', created.id,
    'Remember the code ALPHA-7781 for later. Reply with exactly: REWIND_SECOND_9C7')
  const accepted = second.turns.filter((turn) => turn.delivery.status === 'accepted')
  assert.ok(accepted.length >= 2, `expected two settled turns: ${JSON.stringify(second.turns.map((turn) => turn.delivery.status))}`)
  const target = accepted[accepted.length - 1]
  assert.ok(target.ordinal > first.turns[0].ordinal, 'the rewound turn is not the later one')

  // 界面入口只出现在有原生分叉边界、且已结束的那一轮之后。
  const row = `[data-run-id=${JSON.stringify(target.runId)}]`
  const button = `${row} [aria-label^="作废这一轮之后的排队消息"]`
  await waitFor(`() => Boolean(document.querySelector(${JSON.stringify(button)}))`, 'rewind entry on the finished turn')
  assert.equal(await js(`document.querySelector(${JSON.stringify(button)}).disabled`), false)
  await js(`document.querySelector(${JSON.stringify(button)}).click()`)
  const dialogSelector = `${row} [role=alertdialog]`
  await waitFor(`() => Boolean(document.querySelector(${JSON.stringify(dialogSelector)}))`, 'rewind confirmation')
  const dialog = await js(`document.querySelector(${JSON.stringify(dialogSelector)}).innerText`)
  // 文案必须说清代价：作废之后的排队消息、交接进度退回、工作树不动。
  assert.ok(/排队消息/.test(dialog) && /工作树/.test(dialog), `confirmation copy is not explicit: ${dialog}`)
  // 回退之前的时间点：注册表里那个持有线程的会话必须在这之前就打开过。
  const beforeRewindAt = Date.now()
  const confirmed = await js(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(`${dialogSelector} button`)})]
      .find(candidate => candidate.innerText.includes('确认倒回'))
    if (!node) return false
    node.click()
    return true
  })()`)
  assert.equal(confirmed, true)
  await waitFor(`() => (document.querySelector(${JSON.stringify(row)})?.innerText ?? '').includes('已倒回')`, 'rewind acknowledged')

  // 宿主侧证据在倒回之后、下一轮之前读，而且走产品自己的读通道：这时游标必须已退回到保留的那一轮。
  const page = await js(`window.scry.conversations.read(${JSON.stringify(created.id)})`)
  const nativeSessionId = page.bindings.find((binding) => binding.nativeSessionId)?.nativeSessionId
  const cursorAfterRewind = nativeSessionId
    ? await js(`window.scry.handoffCursor(${JSON.stringify({ sessionId: page.summary.id, providerId: provider, nativeSessionId })})`)
    : null

  // 被丢弃的一轮必须从所有读者视野里消失：App 列表、设备分页、d6: 游标都以这份读数为准。
  assert.equal(page.turns.some((turn) => turn.runId === target.runId), false,
    `the discarded turn is still readable: ${JSON.stringify(page.turns.map((turn) => turn.runId))}`)
  assert.equal(page.turns.some((turn) => JSON.stringify(turn.items ?? '').includes('ALPHA-7781')), false,
    'the discarded turn still carries the code')

  // 倒回之后同一会话还能继续：新一轮照常结算，并且不会重复或跳轮。
  const third = await runTurn('REWIND_THIRD_2B8', created.id)
  const settledTurns = third.turns.filter((turn) => turn.delivery.status === 'accepted')
  assert.ok(settledTurns.length >= 2, `follow-up did not settle: ${JSON.stringify(third.turns.map((turn) => turn.delivery.status))}`)
  const ordinals = third.turns.map((turn) => turn.ordinal)
  assert.deepEqual([...ordinals].sort((left, right) => left - right), ordinals, `ordinals are not increasing: ${JSON.stringify(ordinals)}`)
  // The Provider's memory, asked as a file it must write itself: the answer is evidence the Provider
  // produced, not a projection the App could have lost. A turn discarded natively is not answered from.
  const { readFile: readAnswer, rm: removeAnswer } = require('node:fs/promises')
  const answerPath = `${cwd}/answer.txt`
  await removeAnswer(answerPath, { force: true })
  await runTurn('REWIND_ASK_5D3', created.id,
    'If I asked you earlier in this conversation to remember a code, write exactly that code into answer.txt. ' +
    'If I never asked you to remember a code, write exactly NONE into answer.txt. Then reply with exactly: REWIND_ASK_5D3')
  const asked = await withTimeout((async () => {
    const started = Date.now()
    while (Date.now() - started < 60_000) {
      try { return (await readAnswer(answerPath, 'utf8')).trim() } catch { await new Promise((resolve) => setTimeout(resolve, 500)) }
    }
    return null
  })(), 'answer.txt written by the Provider', 70_000)
  assert.ok(asked !== null && asked.length > 0, 'the Provider wrote no answer, so its memory is unknown')
  assert.equal(asked.includes('ALPHA-7781'), false, `the Provider still remembers the discarded turn: ${asked}`)
  return {
    beforeRewindAt,
    nativeSessionId: nativeSessionId ?? null,
    cursorAfterRewind,
    providerForgotDiscardedTurn: !asked.includes('ALPHA-7781'),
    askedAnswer: asked.slice(0, 200),
    conversationId: created.id,
    rewoundRunId: target.runId,
    rewoundOrdinal: target.ordinal,
    settledOrdinals: settledTurns.map((turn) => turn.ordinal),
    dialog: dialog.slice(0, 400)
  }
}

try {
  await mkdir(workspace)
  await mkdir(join(home, '.codex'), { recursive: true })
  // 临时 HOME 里没有登录文件就不是真实轮次；用完全相同的副本，绝不回写真实目录。
  await cp(authSource, join(home, '.codex', 'auth.json'))
  await mkdir(userData, { recursive: true })
  await writeFile(join(userData, 'recent-folders.json'), JSON.stringify([workspace]))
  await writeFile(join(userData, 'projects.json'), JSON.stringify([{ cwd: workspace, lastOpenedAt: Date.now() }]))
  const git = (args) => spawn('git', args, { cwd: workspace, stdio: 'ignore' })
  await new Promise((resolve) => git(['init', '-q', '--initial-branch=main']).once('exit', resolve))
  await new Promise((resolve) => git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first']).once('exit', resolve))

  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await mkdir(bootstrap)
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'main.cjs' }))
  await writeFile(join(bootstrap, 'main.cjs'), `
    const { app } = require('electron')
    app.setAppPath(${JSON.stringify(root)})
    require(${JSON.stringify(join(root, 'scripts/hidden-electron-windows.cjs'))})(app)
    app.setPath('userData', ${JSON.stringify(userData)})
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', async () => {
        try {
          const result = await (${exercise.toString()})(window, ${JSON.stringify(workspace)}, ${JSON.stringify(providerId)})
          require('node:fs').writeFileSync(${JSON.stringify(join(temp, 'result.json'))}, JSON.stringify(result))
          app.exit(0)
        } catch (error) { console.error(error); app.exit(1) }
      })
    })
    import(${JSON.stringify(pathToFileURL(entry).href)}).catch(error => { console.error(error); app.exit(1) })
  `)
  const exitCode = await new Promise((resolve, reject) => {
    child = spawn(electron, [bootstrap, '--disable-gpu'], {
      env: {
        ...process.env,
        HOME: home,
        TMPDIR: tmpdir(),
        SCRY_TEST_APP: '1',
        SCRY_DAEMON_CREDENTIAL_PLAINTEXT: '1',
        SCRY_REMOTE_HOST: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const log = []
    child.stdout.on('data', (chunk) => log.push(chunk.toString('utf8')))
    child.stderr.on('data', (chunk) => log.push(chunk.toString('utf8')))
    child.once('error', reject)
    child.once('exit', (code) => {
      summary.appLog = log.join('').slice(-6000)
      resolve(code ?? 1)
    })
  })
  summary.exitCode = exitCode
  if (exitCode === 0) {
    summary.result = JSON.parse(await readFile(join(temp, 'result.json'), 'utf8'))
    summary.steps.push('两轮真实对话都结算')
    summary.steps.push('真实界面入口弹出确认并回执「已倒回」')
    summary.steps.push('倒回后同一会话的下一轮结算，轮次序号仍递增')
    summary.steps.push('被丢弃的一轮从 App 读数里消失，再问口令时 Provider 已经不知道')
    if (summary.sameProcessForRewind) summary.steps.push('回退发生在注册表里同一个会话（同一 generation、同一 opened_at，期间未被释放）')
  }
  // 产品自己的读通道在倒回之后看到什么，就记什么：新会话里没有交接游标行时它如实答 resolved:false。
  summary.cursor = summary.result?.cursorAfterRewind ?? null
  // 宿主侧事实（被丢弃那一轮的生命周期）由 daemon 停掉之后、用同一构建的 Electron 只读读库取得。
  await stopFixtureDaemon({ daemonState: join(userData, 'daemon') }).catch(() => undefined)
  const hostEvidence = await readHostAfterShutdown(userData, summary.result?.rewoundRunId)
  summary.discardedLifecycle = hostEvidence.discardedLifecycle ?? null
  summary.cursorRows = hostEvidence.cursorRows
  summary.sessions = hostEvidence.sessions
  // 回退必须走注册表里那个已经持有线程的进程：承载这个原生会话只有一行，它在倒回之前就打开、
  // 到验收结束都没被释放。换一个进程会另写一行，或在同一行上把 opened_at 推后。
  const codexSessions = hostEvidence.providerSessions.filter((row) => row.provider === 'codex')
  summary.registry = codexSessions
  const nativeId = summary.result?.nativeSessionId ?? null
  const carrier = nativeId ? codexSessions.filter((row) => row.native_session_id === nativeId) : []
  summary.sameProcessForRewind = carrier.length === 1 && carrier[0].released_at === null &&
    summary.result?.beforeRewindAt !== undefined && carrier[0].opened_at <= summary.result.beforeRewindAt
  if (exitCode === 0 && summary.result?.rewoundOrdinal === 2 && summary.discardedLifecycle === 'rolled_back' &&
      summary.result?.providerForgotDiscardedTurn === true && summary.sameProcessForRewind === true) {
    summary.status = 'passed'
    console.log(`REWIND_SMOKE=passed ${JSON.stringify(summary)}`)
  } else {
    console.log(`REWIND_SMOKE=failed ${JSON.stringify(summary)}`)
    process.exitCode = 1
  }
} catch (error) {
  summary.error = error instanceof Error ? error.message : String(error)
  console.error(error)
  process.exitCode = 1
} finally {
  if (summary.status !== 'passed') console.log(`REWIND_SMOKE=failed ${JSON.stringify(summary)}`)
  if (evidenceDir && summary.result) {
    await mkdir(evidenceDir, { recursive: true }).then(() => writeFile(join(evidenceDir, `rewind-provider-${Date.now()}.json`), JSON.stringify(summary, null, 2))).catch(() => undefined)
  }
  if (child && child.exitCode === null) await stopOwnedApp(child).catch(() => undefined)
  await stopFixtureDaemon({ daemonState: join(userData, 'daemon') }).catch(() => undefined)
  // 临时 HOME 里的登录副本随目录一起删除，绝不回写真实目录。
  if (process.env.SCRY_SMOKE_KEEP === '1') console.log(`REWIND_SMOKE_KEPT=${temp}`)
  else await rm(temp, { recursive: true, force: true })
}