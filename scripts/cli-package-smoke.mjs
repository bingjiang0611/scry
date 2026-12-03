import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { assertConsumerContract } from './cli-package-consumer-contract.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = join(repoRoot, 'packages', 'turn-recorder-cli')
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const temporaryRoot = mkdtempSync(join(tmpdir(), 'scry-cli-package-smoke-'))
const installRoot = join(temporaryRoot, 'install')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const run = (file, args, options = {}) => execFileSync(file, args, {
  cwd: repoRoot,
  encoding: 'utf8',
  timeout: 60_000,
  ...options
})

try {
  mkdirSync(installRoot)
  writeFileSync(join(installRoot, 'package.json'), '{"private":true}\n')

  const packResult = JSON.parse(run(npm, [
    'pack', packageRoot,
    '--ignore-scripts',
    '--json',
    '--pack-destination', temporaryRoot
  ]))
  // npm 12 keys JSON results by package name; earlier npm versions use an array.
  const packed = Array.isArray(packResult) ? packResult : Object.values(packResult)
  assert.equal(packed.length, 1, 'npm pack should create exactly one tarball')
  assert.equal(packed[0].name, packageJson.name, 'npm pack must describe the requested package')
  const tarball = join(temporaryRoot, packed[0].filename)
  assert.ok(existsSync(tarball), `missing npm tarball: ${tarball}`)

  run(npm, [
    'install', tarball,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock'
  ], { cwd: installRoot })

  const installedRoot = join(installRoot, 'node_modules', packageJson.name)
  const bin = join(installRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'scry.cmd' : 'scry')
  accessSync(bin, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
  assert.ok(existsSync(join(installedRoot, 'dist', 'cli', 'scry.js')), 'tarball is missing the built CLI')
  assert.ok(existsSync(join(installedRoot, 'integrations', 'pi-scry-recorder.mjs')), 'tarball is missing the Pi integration')
  assert.equal(existsSync(join(installedRoot, 'src')), false, 'tarball must not contain TypeScript sources')

  const version = run(bin, ['--version'], { cwd: installRoot }).trim()
  assert.equal(version, packageJson.version, 'installed bin version must match package.json')
  assert.match(run(bin, ['--help'], { cwd: installRoot }), /^Usage:/m)

  const workspace = join(temporaryRoot, 'workspace')
  mkdirSync(workspace)
  run('git', ['init', '-q'], { cwd: workspace })
  const initOutput = run(bin, ['init', '--providers', 'claude,codex,qoder,opencode'], { cwd: workspace })
  assert.match(initOutput, /Scry 已初始化/)
  assert.ok(existsSync(join(workspace, 'scry.config.json')), 'init should create recorder config')
  assert.ok(existsSync(join(workspace, '.scry', 'provider-hook.sh')), 'init should create provider bridge')
  assert.ok(existsSync(join(workspace, '.opencode', 'plugins', 'scry-recorder.js')), 'init should create OpenCode plugin')
  const codexHooks = readFileSync(join(workspace, '.codex', 'hooks.json'), 'utf8')
  assert.equal((codexHooks.match(/codex UserPromptSubmit/g) ?? []).length, 1, 'init should add one Codex prompt hook')
  run(bin, ['init', '--providers', 'claude,codex,qoder,opencode'], { cwd: workspace })
  assert.equal((readFileSync(join(workspace, '.codex', 'hooks.json'), 'utf8').match(/codex UserPromptSubmit/g) ?? []).length, 1, 'init should be idempotent')

  const doctor = JSON.parse(run(bin, ['doctor', '--workspace', workspace], { cwd: installRoot }))
  assert.equal(doctor.healthy, true, 'fresh installed CLI should pass doctor')
  assert.equal(doctor.capture.toolOutput, 'full', 'init must enable raw tool bodies without manual configuration')

  const hook = join(workspace, '.scry', 'provider-hook.sh')
  run(hook, ['claude', 'UserPromptSubmit'], {
    cwd: workspace,
    input: JSON.stringify({ session_id: 'package-smoke', prompt: 'record this turn', cwd: workspace })
  })
  try {
    let daemon
    const deadline = Date.now() + 30_000
    do {
      daemon = JSON.parse(run(bin, ['recorder', 'status', '--workspace', workspace], { cwd: installRoot }))
      if (!daemon.running) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    } while (!daemon.running && Date.now() < deadline)
    assert.equal(daemon.running, true, 'first direct hook should start the workspace daemon')

    run(hook, ['claude', 'PreToolUse'], {
      cwd: workspace,
      input: JSON.stringify({ session_id: 'package-smoke', tool_name: 'Bash', tool_use_id: 'smoke-tool', tool_input: { command: 'echo ok', token: 'SMOKE_INPUT_SECRET' }, cwd: workspace })
    })
    run(hook, ['claude', 'PostToolUse'], {
      cwd: workspace,
      input: JSON.stringify({ session_id: 'package-smoke', tool_name: 'Bash', tool_use_id: 'smoke-tool', tool_response: `${'正文😀'.repeat(300)}\npassword=SMOKE_OUTPUT_SECRET\nfinished`, cwd: workspace })
    })
    run(hook, ['claude', 'Stop'], {
      cwd: workspace,
      input: JSON.stringify({ session_id: 'package-smoke', assistant_response: 'done', cwd: workspace })
    })
    const records = JSON.parse(run(bin, ['turns', 'list', '--workspace', workspace], { cwd: installRoot }))
    assert.equal(records.length, 1, 'initialized provider bridge should write one completed turn')
    assert.equal(records[0].status, 'completed')
    assert.equal(records[0].endReason, 'provider_terminal')
    // Claude lifecycle hooks carry no clock of their own, so the end time is Scry's observation of
    // the terminal event. That is still this turn's own evidence, unlike the next prompt's arrival.
    assert.equal(records[0].completedAtSource, 'recorder_observed_terminal')
    const claudeHooks = JSON.parse(readFileSync(join(workspace, '.claude', 'settings.local.json'), 'utf8')).hooks
    assert.equal(claudeHooks.SessionEnd[0].hooks[0].timeout, 3, 'Claude session end must keep the tight budget')
    // A session end after the turn already committed is shutdown noise, not a second record.
    run(hook, ['claude', 'SessionEnd'], {
      cwd: workspace,
      input: JSON.stringify({ session_id: 'package-smoke', reason: 'other', cwd: workspace })
    })
    assert.equal(
      JSON.parse(run(bin, ['turns', 'list', '--workspace', workspace], { cwd: installRoot })).length,
      1,
      'session end must not create a second record'
    )
    const record = JSON.parse(run(bin, ['turns', 'show', records[0].recordId, '--workspace', workspace], { cwd: installRoot }))
    const call = record.tools.value[0]
    assert.equal(call.inputContent.redaction, 'disabled')
    assert.ok(call.outputContent.savedBytes > 500, 'default recording must retain more than a summary')
    assert.match(call.outputContent.content, /finished$/)
    assert.match(call.inputContent.content, /SMOKE_INPUT_SECRET/)
    assert.match(call.outputContent.content, /SMOKE_OUTPUT_SECRET/)

    // The installed tarball must record native Qoder metering without importing an SDK.
    const transcript = join(workspace, 'qoder-native.jsonl')
    writeFileSync(transcript, '')
    const qoderPayload = { session_id: 'qoder-package-smoke', promptId: 'qoder-turn', cwd: workspace, transcript_path: transcript }
    run(hook, ['qoder', 'UserPromptSubmit'], { cwd: workspace, input: JSON.stringify({ ...qoderPayload, prompt: 'credits fixture' }) })
    const native = [
      { type: 'user', uuid: 'qoder-user', promptId: 'qoder-turn', sessionId: qoderPayload.session_id, cwd: workspace, message: { content: 'credits fixture' } },
      { type: 'assistant', uuid: 'qoder-assistant', parentUuid: 'qoder-user', sessionId: qoderPayload.session_id, cwd: workspace,
        message: { id: 'qoder-message', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 4, output_tokens: 1, request_id: 'request', credits: 1.5, original_credits: 9, billable: true } } }
    ]
    writeFileSync(transcript, native.map((row) => JSON.stringify(row)).join('\n') + '\n')
    run(hook, ['qoder', 'Stop'], { cwd: workspace, input: JSON.stringify(qoderPayload) })
    const summary = JSON.parse(run(bin, ['turns', 'summary', qoderPayload.session_id, '--workspace', workspace], { cwd: installRoot }))
    assert.equal(summary.usage.credits.amount, 1.5)
    assert.equal(summary.usage.credits.unit, 'credits')
    assert.equal(summary.usage.credits.status, 'partial')
    assert.equal(summary.usage.costUsd, null, 'Qoder Credits must not become USD')
    assert.equal(JSON.parse(run(bin, ['turns', 'verify', '--workspace', workspace], { cwd: installRoot })).ok, true)
  } finally {
    run(bin, ['recorder', 'stop', '--workspace', workspace], { cwd: installRoot })
  }

  const consumerContract = assertConsumerContract({ installRoot, installedRoot, packageName: packageJson.name, version, temporaryRoot, recordedWorkspace: workspace })

  // Real installed CLI processes share the production lock; a second identity starts at the current record and does not replay the first one's deliveries.
  const callback = join(workspace, 'callback.sh')
  const capture = join(workspace, 'notifications.jsonl')
  writeFileSync(callback, `#!/bin/sh\ncat >> ${JSON.stringify(capture)}\n`)
  chmodSync(callback, 0o700)
  const deliveryEnv = fingerprint => ({ ...process.env, HOME: temporaryRoot, SCRY_AUTO_UPDATE: '0',
    SCRY_RECORDER_COMMIT_HOOK: callback, SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: fingerprint })
  const drainArgs = ['recorder', 'notify-drain', '--workspace', workspace]
  const execute = promisify(execFile)
  // Records committed before any callback are owed, but never backfilled: an untriggered drain reports the
  // backlog (exit 3) and still sends nothing to a hook identity that has no checkpoint.
  const silentDrain = async fingerprint => {
    const failure = await execute(bin, drainArgs, { cwd: workspace, env: deliveryEnv(fingerprint), encoding: 'utf8', timeout: 60_000 })
      .then(value => { throw new Error(`expected a pending backlog, got ${value.stdout}`) }, error => error)
    assert.equal(failure.code, 3, String(failure.stderr))
    const report = JSON.parse(failure.stdout)
    assert.equal(report.delivered, 0)
    assert.ok(report.pending > 0, 'a workspace that owes records must not report an empty backlog')
  }
  await silentDrain('cli')
  await silentDrain('app')
  assert.equal(existsSync(capture) ? readFileSync(capture, 'utf8') : '', '', 'no callback may receive pre-hook records')
  // A commit made while the callback is configured is delivered exactly once, by that commit.
  const beforeDelivery = JSON.parse(run(bin, ['turns', 'list', '--workspace', workspace], { cwd: installRoot })).length
  for (const event of [['claude', 'UserPromptSubmit', { session_id: 'package-smoke-delivery', prompt: 'deliver me', cwd: workspace }],
    ['claude', 'Stop', { session_id: 'package-smoke-delivery', assistant_response: 'delivered', cwd: workspace }]]) {
    run(hook, [event[0], event[1]], { cwd: workspace, env: deliveryEnv('cli'), input: JSON.stringify(event[2]) })
  }
  const callbackLines = () => (existsSync(capture) ? readFileSync(capture, 'utf8').trim() : '')
  const deadline = Date.now() + 20_000
  while (callbackLines() === '' && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  assert.notEqual(callbackLines(), '', 'a commit made while the callback is configured must reach it')
  const delivered = callbackLines().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(delivered.map((notification) => notification.sequence), [beforeDelivery + 1])
  assert.equal(JSON.parse(run(bin, drainArgs, { cwd: workspace, env: deliveryEnv('cli') })).delivered, 0)
  // A second identity owes nothing: it neither replays that record nor borrows the first identity's position.
  await silentDrain('app')
  assert.equal(readFileSync(capture, 'utf8').trim().split('\n').length, 1)
  const { commitNotificationStatus } = await import(pathToFileURL(join(installedRoot, 'dist/core/turn-recorder/store.js')).href)
  const legacyPath = join(workspace, '.scry/notifications/commit-hook-state.json')
  const legacy = JSON.stringify({ schemaVersion: 1, hookFingerprint: 'old-app', ackedThrough: 1 })
  writeFileSync(legacyPath, legacy)
  assert.deepEqual(await commitNotificationStatus(join(workspace, '.scry'), deliveryEnv('cli')),
    { ackedThrough: beforeDelivery + 1, notifyBacklog: 0 })
  assert.equal(await commitNotificationStatus(join(workspace, '.scry'), deliveryEnv('app')).then((status) => status.ackedThrough), null)
  for (const fingerprint of ['cli', 'app']) {
    await execute(bin, drainArgs, { cwd: workspace, env: deliveryEnv(fingerprint), encoding: 'utf8', timeout: 60_000 })
      .then(value => value, error => error)
    assert.equal(readFileSync(legacyPath, 'utf8'), legacy, 'new CLI must not overwrite the old App cursor')
  }

  process.stdout.write(`${JSON.stringify({ package: packageJson.name, version, bin: 'ok', init: 'idempotent', hook: 'recorded', doctor: 'healthy', concurrentNotifications: 'isolated', legacyCursor: 'preserved', consumerContract })}\n`)
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true })
}
