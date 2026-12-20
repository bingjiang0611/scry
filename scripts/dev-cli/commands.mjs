import { readFileSync } from 'node:fs'
import * as abi from './abi.mjs'
import * as app from './app.mjs'
import * as daemon from './daemon.mjs'
import * as ui from './ui.mjs'
import * as chat from './chat.mjs'
import * as fault from './fault.mjs'
import * as state from './state.mjs'
import * as db from './db.mjs'
import * as evidence from './evidence.mjs'
import * as verify from './verify.mjs'
import { runDoctor } from './doctor.mjs'
import { seedInstance, seedPresets } from './seed.mjs'
import { offlineLifecycle } from './offline.mjs'
import { commandSchema } from './cli-args.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL, EXIT_AWAITING_INPUT, EXIT_UNKNOWN_TIMEOUT } from './protocol.mjs'

/** @typedef {import('./cli-args.mjs').Field} Field */
/** @typedef {import('./cli-args.mjs').Command} Command */
/** @typedef {import('./cli-args.mjs').Handler} Handler */

/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
const str = (description, options) => ({ type: 'string', description, ...options })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
const int = (description, options) => ({ type: 'integer', description, minimum: 0, ...options })
/** @param {string} description @param {boolean} [value] @returns {Field} */
const flag = (description, value = false) => ({ type: 'boolean', description, default: value })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
const path = (description, options) => str(description, { path: true, ...options })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
const json = (description, options) => ({ type: 'json', description, ...options })
/** @param {string} description @param {readonly string[]} choices @param {string} [value] */
const oneOf = (description, choices, value) => str(description, { enum: choices, default: value })
/** @param {string} description @param {Record<string, Command>} children @returns {Command} */
const group = (description, children) => ({ description, children })
/** @param {string} description @param {Handler} run @param {Record<string, Field>} [args]
 * @param {Record<string, Field>} [options] @param {Command['stream']} [stream] @returns {Command} */
const cmd = (description, run, args = {}, options = {}, stream) => ({ description, run, args, options, stream })

const id = { id: str('Managed instance ID or alias') }
const optionalId = { id: { ...id.id, optional: true } }
const conv = { ...id, convId: str('Conversation ID') }
const run = { ...id, runId: str('Run ID') }
const prompt = str('Prompt text')
const provider = str('Provider ID')
const profile = str('Provider profile ID')
const workspace = path('Workspace directory')
const mode = oneOf('Launch Provider mode', ['real', 'smoke', 'none'], 'real')
const model = str('Model ID')
const effort = str('Reasoning effort')
const timeout = int('Timeout in milliseconds', { key: 'timeoutMs', minimum: 1, maximum: 2_147_483_647 })
const launch = {
  name: str('Instance alias'), provider: mode,
  home: oneOf('HOME isolation mode (defaults to real for real Provider, empty otherwise)', ['real', 'staged', 'empty']),
  workspace, 'smoke-set': oneOf('Smoke fixture set (defaults to side-chat in smoke mode)', ['default', 'conversations', 'side-chat']),
  only: str('Comma-separated allowlist of real Providers'), disable: str('Comma-separated blocklist of real Providers'),
  'copy-auth': flag('Copy supported authentication into a staged HOME'), 'remote-host': flag('Enable remote host'),
  'auto-fix': { ...flag('Prepare the build and isolated ABI automatically', true), key: 'noAutoFix', invert: true },
  'wait-timeout': { ...timeout, description: 'Startup timeout in milliseconds', key: 'waitTimeoutMs', default: 60_000 }
}
const keep = { 'keep-data': flag('Retain isolated instance data'), 'keep-auth': flag('Retain staged auth when keeping data') }
const restart = { 'interrupt-runs': flag('Explicitly allow interruption of active runs') }
const readTarget = { 'target-real': flag('Read from real userData instead of a managed instance') }
/** @param {Command} node @returns {Command} */
const isolatedOnly = node => ({ ...node, isolatedOnly: true, options: {
  ...node.options, 'target-real': flag('Always refused for this command (exit 4)')
} })
const offline = flag('Stop a verified idle test daemon, then restore it after capture')
const dbOptions = { ...readTarget, db: oneOf('Database to open', ['main', 'orch'], 'main'), offline, limit: int('Row limit', { default: 1000, minimum: 1 }) }
const queryOptions = { ...dbOptions, 'max-bytes': int('Maximum output bytes', { minimum: 1 }),
  param: json('SQL binding as JSON; repeat for positional values or supply one named object', { repeat: true }) }
const out = path('Output path', { key: 'outPath' })
const file = path('Input file; - reads stdin', { stdin: true })
const pointer = { selector: str('CSS selector'), text: str('Visible text'), index: int('Zero-based match index'), timeout }
const logTail = int('Maximum number of log entries')
const waitStream = flag('Emit read-only trace and status events as NDJSON')
const plan = { changed: flag('Include tracked and untracked changes'), 'base-ref': str('Git base ref'),
  feature: str('Feature rule ID (repeatable)', { repeat: true }), file: path('Changed file (repeatable)', { key: 'files', repeat: true }) }

/** @param {Parameters<Handler>[0]} o */
const withOffline = o => ({ ...o, lifecycleHooks: offlineLifecycle })
/** @param {Parameters<Handler>[0]} o */
function sqlOptions(o) {
  const { param, ...options } = o
  const named = param?.filter(value => value !== null && typeof value === 'object') ?? []
  if (named.length && (param.length !== 1 || Array.isArray(named[0]))) {
    throw new DevCliError('Use one JSON object for named bindings, or repeat --param with scalar JSON values', { code: 'invalid_params' })
  }
  return { ...withOffline(options), sql: o.sql, params: named[0] ?? param }
}
/** @param {Parameters<Handler>[0]} o */
function stateContent({ content, file, relPath, ...options }) {
  if ((content === undefined) === (file === undefined)) throw new DevCliError('Provide one content argument or --file', { code: 'state_content_required' })
  return { ...options, relPath, content: file === undefined ? content : readFileSync(file === '-' ? 0 : file) }
}

export const exitCodes = {
  0: 'Success', [EXIT_ERROR]: 'Invalid input, failed operation or assertion', [EXIT_NOT_FOUND]: 'Instance or process not found',
  [EXIT_ENV_NOT_READY]: 'Build, runtime or probe not ready', [EXIT_GUARDRAIL]: 'Isolation or safety boundary rejected the operation',
  [EXIT_CONFLICT]: 'Concurrent operation or incompatible state', [EXIT_AWAITING_INPUT]: 'Waiting for human input',
  [EXIT_UNKNOWN_TIMEOUT]: 'Timeout or unknown outcome (does not cancel the backend run)'
}

/** @type {Command} */
export const commands = group('Scry development and isolated instance diagnostics', {
  doctor: cmd('Check local build, ABI, environment and instances', runDoctor, {}, {
    fix: flag('Prepare the build/runtime and prune verified dead registrations'), hooks: flag('Include Git hooks in --fix'),
    abi: { ...oneOf('ABI probes to run', ['all', 'both', 'node', 'electron'], 'all'), key: 'abiTarget' },
    'check-display': flag('Check Linux display configuration')
  }),
  abi: group('Probe or explicitly switch native ABI', {
    status: cmd('Probe SQLite and PTY in Node and Electron', ({ repoRoot }) => abi.probeAllAbis(repoRoot)),
    'to-node': cmd('Explicitly switch the repository ABI to Node', ({ repoRoot }) => abi.switchMainRepoAbi(repoRoot, 'node')),
    'to-electron': cmd('Explicitly switch the repository ABI to Electron', ({ repoRoot }) => abi.switchMainRepoAbi(repoRoot, 'electron'))
  }),
  app: group('Manage isolated Electron instances', {
    start: cmd('Start an isolated App', app.appStart, {}, { ...launch, visible: flag('Show the test window'),
      'disable-gpu': flag('Explicitly disable GPU for this test'), 'fault-harness': flag('Enable test fault injection'),
      observer: { ...flag('Keep the continuous observer attached', true), invert: true, key: 'noObserver' },
      seed: oneOf('Seed before launch in the generated workspace', seedPresets) }),
    ls: cmd('List registered Apps', app.appList), status: cmd('Read App status and liveness', app.appStatus, id),
    restart: isolatedOnly(cmd('Restart an App and verify readiness', app.appRestart, id, { ...restart, 'with-daemon': flag('Restart the daemon too') })),
    crash: isolatedOnly(cmd('Crash a verified test process', app.appCrash, id, { target: oneOf('Process to crash', ['app', 'daemon', 'renderer'], 'app') })),
    stop: isolatedOnly(cmd('Stop and clean up an App', app.appStop, optionalId, { ...keep, all: flag('Stop all registered Apps in this worktree') })),
    rm: isolatedOnly(cmd('Remove an already-stopped App', app.appRemove, id)),
    logs: cmd('Read App and daemon log tails', app.appLogs, id, { source: oneOf('Log source', ['both', 'app', 'daemon'], 'both'),
      tail: { ...logTail, default: 100 }, grep: str('Filter lines by regular expression') })
  }),
  daemon: group('Manage and query isolated daemons', {
    start: cmd('Start a standalone or supervised daemon', daemon.daemonStart, {}, { ...launch, supervised: flag('Launch under the daemon supervisor') }),
    status: cmd('Read daemon identity and info', daemon.daemonStatus, id),
    call: cmd('Call one daemon wire operation', daemon.daemonCall, { ...id, op: str('Wire operation'),
      payload: json('Wire payload object or absent', { optional: true, shape: 'object', literal: 'absent' }) }, {
      method: str('Wire method'), args: json('Wire argument list', { shape: 'array' }),
      absent: int('Omitted wire argument index (repeatable)', { repeat: true }), timeout
    }),
    subscribe: cmd('Read a subscription or follow its cursor', (o, ctx) => {
      if (o.timeoutMs !== undefined) ctx.deadline?.(o.timeoutMs)
      return daemon.daemonSubscribe({ ...o, id: o.id, signal: ctx.signal,
        onFrame: ctx.emit ? frame => ctx.emit(frame.event === 'disconnected' ? 'warning' : 'event', frame) : undefined })
    }, id, {
      views: str('Comma-separated sessions, activeRuns, detail', { default: 'activeRuns' }), session: str('Session key for detail'),
      cursor: str('Opaque base64url cursor'), 'wait-ms': int('Long-poll interval in milliseconds', { maximum: 120_000 }),
      follow: flag('Follow as NDJSON until interrupted'), timeout
    }, 'follow'),
    restart: isolatedOnly(cmd('Restart daemon and verify the socket', daemon.daemonRestart, id, restart)),
    crash: isolatedOnly(cmd('Crash the registered daemon', daemon.daemonCrash, id)),
    stop: isolatedOnly(cmd('Stop and clean up daemon', daemon.daemonStop, id, keep))
  }),
  ui: group('Drive the registered test renderer', {
    click: cmd('Click an element', ui.uiClick, id, pointer), dblclick: cmd('Double-click an element', ui.uiDblclick, id, pointer),
    hover: cmd('Hover over an element', ui.uiHover, id, pointer),
    type: cmd('Type into a field', ui.uiType, { ...id, text: str('Text to type') }, { selector: { ...pointer.selector, required: true }, index: pointer.index, timeout, clear: flag('Clear before typing') }),
    key: cmd('Press a key combination', ui.uiKey, { ...id, combo: str('Key combination, e.g. Cmd+Shift+R') }),
    resize: cmd('Resize the viewport', ui.uiResize, { ...id, width: int('Width in pixels', { minimum: 1 }), height: int('Height in pixels', { minimum: 1 }) }),
    reload: cmd('Reload and verify the renderer', ui.uiReload, id, { timeout }),
    wait: cmd('Wait for an element or expression', ui.uiWait, id, { ...pointer, expr: str('Renderer expression'), gone: flag('Wait for absence') }),
    screenshot: cmd('Capture a PNG', ui.uiScreenshot, id, { out: { ...out, required: true }, full: flag('Capture the full page') }),
    snapshot: cmd('Read a bounded DOM snapshot', ui.uiSnapshot, id, { selector: pointer.selector, 'max-text': int('Maximum text length', { default: 4000 }) }),
    console: cmd('Read captured console logs', ui.uiConsole, id, { tail: { ...logTail, default: 50 }, level: str('Console level filter') }),
    eval: cmd('Evaluate in the test renderer', ui.uiEval, { ...id, expr: str('JavaScript expression') }, { timeout }),
    rpc: cmd('Invoke a typed preload method', ui.uiRpc, { ...id, methodPath: str('Dotted preload method name'),
      args: json('JSON argument array', { shape: 'array', optional: true }) }, { timeout }),
    'select-project': cmd('Open a project draft by pointer', ui.uiSelectProject, { ...id, cwd: path('Project directory') }, { timeout }),
    'new-chat': cmd('Open a new chat by pointer', ui.uiNewChat, id, { cwd: path('Project directory'), conv: str('Conversation ID', { key: 'convId' }), timeout }),
    'select-provider': cmd('Select a Provider by pointer', ui.uiSelectProvider, { ...id, provider }, { profile, timeout }),
    'select-profile': cmd('Select a Pi profile by pointer', ui.uiSelectProvider, { ...id, profile }, { provider: { ...provider, default: 'pi' }, timeout }),
    'select-model': cmd('Select a model by pointer', ui.uiSelectModel, { ...id, model }, { effort, timeout }),
    send: cmd('Send a prompt by pointer', ui.uiSend, { ...id, prompt }, { timeout }),
    answer: cmd('Answer a visible question by pointer', ui.uiAnswer, { ...id, choice: str('Visible choice or answer') }, { 'question-id': str('Question ID'), timeout })
  }),
  chat: group('Create, drive and inspect test conversations', {
    providers: cmd('Read Provider descriptors', chat.chatProviders, id),
    controls: cmd('Read actual Provider run controls', chat.chatControls, id, { provider: { ...provider, required: true }, profile, cwd: workspace }),
    new: cmd('Create a conversation', chat.chatNew, id, { workspace, provider, profile }),
    list: cmd('List conversations', chat.chatList, id, { workspace }),
    read: cmd('Read conversation history', chat.chatRead, conv, { 'with-items': flag('Include turn items') }),
    send: cmd('Send and optionally wait for settlement', (o, ctx) => chat.chatSend({ ...o, id: o.id, prompt: o.prompt, signal: ctx.signal,
      onEvent: ctx.emit ? event => ctx.emit('event', event) : undefined }), { ...id, prompt }, {
      workspace, conv: str('Conversation ID', { key: 'convId' }), provider, profile, model, effort, permission: str('Provider permission mode'),
      attach: path('Attachment file (repeatable)', { repeat: true }), via: oneOf('Send channel', ['rpc', 'ui'], 'rpc'),
      wait: flag('Wait for settlement', true), stream: waitStream, timeout, 'command-id': str('Stable send intent ID')
    }, 'stream'),
    wait: cmd('Observe a run without cancelling it', (o, ctx) => chat.chatWait({ ...o, id: o.id, signal: ctx.signal,
      onEvent: ctx.emit ? event => ctx.emit('event', event) : undefined }), run, { timeout, stream: waitStream }, 'stream'),
    status: cmd('Read run status', chat.chatStatus, run),
    questions: cmd('List pending questions', chat.chatQuestions, id, { run: str('Filter by run ID', { key: 'runId' }) }),
    answer: cmd('Answer a pending question', chat.chatAnswer, { ...id, questionId: str('Question ID') }, { answer: str('Answer text or JSON answer map', { required: true }) }),
    queue: cmd('Inspect the host queue', chat.chatQueue, conv), steer: cmd('Steer a live run', chat.chatSteer, { ...conv, prompt }),
    stop: cmd('Stop a run', chat.chatStop, run),
    fork: cmd('Fork from a run', chat.chatFork, conv, { 'from-run': str('Source run ID', { key: 'fromRunId', required: true }) }),
    rewind: cmd('Rewind from a turn', chat.chatRewind, { ...conv, ordinal: int('Turn ordinal', { minimum: 1 }) }),
    delete: cmd('Preview then delete a conversation', chat.chatDelete, conv)
  }),
  fault: group('Control the isolated App fault harness', {
    arm: cmd('Arm a fault', fault.faultArm, { ...id, kind: oneOf('Fault kind', fault.faultKinds) }, {
      phase: oneOf('Injection phase', ['before-commit', 'after-commit'], 'after-commit'), conv: str('Match conversation ID'), prompt: str('Match prompt text') }),
    status: cmd('Read fault receipts', fault.faultStatus, id),
    release: cmd('Release delayed history', fault.faultRelease, { ...id, kind: oneOf('Releasable fault', ['late-history']) }),
    clear: cmd('Clear fault markers', fault.faultClear, id)
  }),
  state: group('Read, modify or compare isolated userData', {
    inspect: cmd('Inspect userData state', state.stateInspect, optionalId, readTarget),
    read: cmd('Read a file under userData', state.stateRead, { id: optionalId.id, relPath: str('Path relative to userData') }, readTarget),
    write: isolatedOnly(cmd('Write a file under isolated userData', o => state.stateWrite(stateContent(o)), { ...id, relPath: str('Path relative to userData'),
      content: str('Literal content', { optional: true }) }, { file })),
    rm: isolatedOnly(cmd('Remove a path under isolated userData', state.stateRemove, { ...id, relPath: str('Path relative to userData') }, { recursive: flag('Remove a directory recursively') })),
    snapshot: cmd('Capture state with per-source coverage', o => state.stateSnapshot(withOffline(o)), id, { consistent: offline, out }),
    diff: cmd('Compare two state snapshots', o => state.stateDiff({ beforePath: o.beforePath, afterPath: o.afterPath }), { beforePath: path('Before snapshot'), afterPath: path('After snapshot') })
  }),
  db: group('Inspect and query SQLite state', {
    tables: cmd('List database tables', o => db.dbTables(withOffline(o)), optionalId, dbOptions),
    schema: cmd('List SQLite DDL', o => db.dbSchema(withOffline(o)), optionalId, { ...dbOptions, table: str('Filter by table') }),
    explain: cmd('Read SQLite query plan', o => db.dbExplain(sqlOptions(o)), { id: optionalId.id, sql: str('SQL statement') }, queryOptions),
    integrity: cmd('Check database integrity', o => db.dbIntegrity(withOffline(o)), optionalId, dbOptions),
    query: cmd('Run read-only SQL', o => db.dbQuery(sqlOptions(o)), { id: optionalId.id, sql: str('Read-only SQL statement') }, queryOptions),
    exec: isolatedOnly(cmd('Execute SQL against isolated userData', o => db.dbExec(sqlOptions(o)), { ...id, sql: str('SQL or - to read stdin', { optional: true }) },
      { ...queryOptions, file, transaction: flag('Wrap SQL in a transaction', true) }))
  }),
  seed: cmd('Seed a stopped test instance', o => seedInstance({ ...o, preset: o.preset, args: { turns: o.turns, bodyBytes: o.bodyBytes } }),
    { ...id, preset: oneOf('Fixture preset', seedPresets) }, { turns: int('Fixture turn count'), 'body-bytes': int('Fixture bytes per turn') }),
  inspect: cmd('Summarize a registered instance', evidence.runInspect, id),
  evidence: cmd('Join run evidence without hiding missing sources', o => evidence.runEvidence({ ...withOffline(o), runId: o.runId }), run, { offline }),
  timeline: cmd('Merge bounded instance event logs', evidence.runTimeline, id, { run: str('Run ID filter', { key: 'runId' }), limit: int('Event limit') }),
  watch: cmd('Follow instance logs as NDJSON', (o, ctx) => evidence.runWatch({ ...o, signal: ctx.signal,
    onFrame: ({ type, payload }) => { if (type === 'warning' || type === 'event') ctx.emit?.(type, payload) } }), id,
    { run: str('Run ID filter', { key: 'runId' }), timeout: { ...timeout, minimum: 0, default: 30_000 } }, true),
  dump: cmd('Export a redacted reproduction bundle', state.dumpReproBundle, id, { out: path('Output directory', { key: 'outDir', required: true }) }),
  assert: cmd('Check an evidence assertion', evidence.runAssert, { ...id, spec: json('Assertion specification object', { shape: 'object' }) }),
  verify: group('Plan or run development verification', {
    plan: cmd('Separate local checks, expected CI and merge gates', verify.verifyPlan, {}, plan),
    run: cmd('Run selected local checks', (o, ctx) => verify.verifyRun({ ...o, signal: ctx.signal,
      onStep: ctx.emit ? step => ctx.emit('event', step) : undefined }), {}, { ...plan,
      level: oneOf('Local verification level', ['L0', 'L1'], 'L0'), 'auto-abi': flag('Prepare isolated Electron ABI as needed', true),
      'dry-run': flag('Plan steps without executing them'), foreground: flag('Allow checks requiring a foreground window') }),
    catalog: cmd('List npm scripts, executables and mapped checks', verify.verifyCatalog, {}, { grep: str('Filter names or descriptions') })
  }),
  schema: cmd('Show the CLI JSON Schema tree or one command', ({ command }) => commandSchema(commands, exitCodes, command),
    { command: str('Command path, e.g. db query', { optional: true, rest: true }) })
})
