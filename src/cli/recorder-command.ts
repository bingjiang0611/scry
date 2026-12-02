import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { type ParsedArgs, workspaceOf, readStdin, flag, intFlag, providerOf, print, listFlags } from './command-args.js'
import {
  sendRecorderDaemonHook, startRecorderDaemon, serveRecorderDaemon, recorderDaemonStatus, stopRecorderDaemon,
  RecorderHookRejected, recorderSocketPath, resolveTargetRecorderVersion, shouldReplaceDaemon
} from '../core/turn-recorder/daemon.js'
import { daemonRequest } from '../core/turn-recorder/daemon-transport.js'
import { captureCommand, sessionHookCommand } from './capture-command.js'
import { handleRecorderHook, recorderEnablement, recoverRecorder, refreshRecorderPendingHealth, type RecorderRecoveryScope } from '../core/turn-recorder/recorder.js'
import { recordError, drainCommitNotifications, retryCommitNotifications, RECORDER_VERSION, readHealth, commitNotificationStatus } from '../core/turn-recorder/store.js'
import { resolveCommitHookActivation, commitHookEnv, revokeCommitHookGrant, inspectCommitHookBundle, writeCommitHookGrant } from '../core/turn-recorder/commit-hook-grant.js'
import { runIdleAutoUpdate } from './update.js'
import { readHookSkips } from '../core/turn-recorder/hook-diagnostics.js'
import { resolveRecorderLocation } from '../core/turn-recorder/config.js'
import { repairRecordContent } from '../core/turn-recorder/content-repair.js'
import { appTraceContentRoots } from '../core/turn-recorder/app-trace-content.js'


export async function hookCommand(args: ParsedArgs): Promise<number> {
  if (flag(args, 'capture-mode') !== undefined) return sessionHookCommand(args)
  const quiet = args.flags.has('quiet')
  const verbose = args.flags.has('verbose') && !quiet
  const workspace = workspaceOf(args)
  let delegatedToCore = false
  try {
    const source = await readStdin()
    const payload = source.trim() ? JSON.parse(source) as Record<string, unknown> : {}
    const event = flag(args, 'event')
    if (!event) throw new Error('--event is required')
    const provider = providerOf(args)
    const managed = args.flags.has('managed')
    const daemonEnabled = !managed && process.env.SCRY_RECORDER_TRANSPORT !== 'direct'
    const daemonTried = daemonEnabled && process.env.SCRY_RECORDER_DAEMON_TRIED === '1'
    const daemonRejected = daemonEnabled && !daemonTried && process.env.SCRY_RECORDER_DAEMON_REJECTED !== undefined
    let daemonUnknownDelivery = false
    let daemonRefusedEvent = false
    const sendBudgetMs = event === 'UserPromptSubmit' || event === 'Stop' ? 4_000 : 1_000
    const send = (): Promise<Record<string, unknown>> => sendRecorderDaemonHook({
      provider,
      event,
      workspace,
      payload,
      timeoutMs: sendBudgetMs
    })
    const startHandoff = async (): Promise<boolean> => {
      const scriptPath = process.argv[1]
      if (!scriptPath) return false
      return startRecorderDaemon({
        workspace,
        scriptPath,
        waitForReady: false,
        detachReplace: true
      }).then(() => true, () => false)
    }
    const queueBeforeHandoff = async (): Promise<boolean> => {
      delegatedToCore = true
      const queued = await handleRecorderHook({
        provider,
        event,
        workspace,
        payload,
        managed,
        queueOnly: true,
        ancestryFromPid: process.ppid
      })
      if (verbose) print(queued)
      return queued.status !== 'disabled'
    }
    const waitForHandoffDrain = async (targetVersion: string, budgetMs: number): Promise<boolean> => {
      const deadline = Date.now() + budgetMs
      const socketPath = recorderSocketPath(workspace)
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const status = await recorderDaemonStatus(workspace, process.env, Math.min(500, Math.max(50, remaining)))
        if (status.running && !shouldReplaceDaemon(status.recorderVersion, targetVersion)) {
          const drainBudget = deadline - Date.now()
          if (drainBudget <= 50) return false
          try {
            const response = await daemonRequest(socketPath, {
              method: 'POST',
              path: '/v1/wake',
              headers: { 'x-scry-wake-drain': '1' },
              timeoutMs: drainBudget
            })
            return response.statusCode === 200
          } catch {
            return false
          }
        }
        const sleepMs = Math.min(50, Math.max(0, deadline - Date.now()))
        if (sleepMs <= 0) break
        await new Promise((resolvePromise) => setTimeout(resolvePromise, sleepMs))
      }
      return false
    }
    type SendOutcome = 'delivered' | 'not-applied' | 'unknown'
    const classify = (error: unknown): SendOutcome => {
      if (error instanceof RecorderHookRejected) {
        return error.statusCode >= 500 ? 'unknown' : 'not-applied'
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return code === 'ENOENT' || code === 'ECONNREFUSED' ? 'not-applied' : 'unknown'
    }
    if (daemonEnabled && !daemonTried) {
      const redeliver = async (): Promise<SendOutcome> => {
        if (daemonRejected) {
          const existing = await recorderDaemonStatus(workspace)
          const targetVersion = await resolveTargetRecorderVersion(process.argv[1])
          if (!existing.running || shouldReplaceDaemon(existing.recorderVersion, targetVersion)) {
            if (!await queueBeforeHandoff()) return 'delivered'
            if (await startHandoff()) await waitForHandoffDrain(targetVersion, sendBudgetMs)
            return 'delivered'
          }
        }
        let outcome: SendOutcome
        try {
          const result = await send()
          if (verbose) print(result)
          return 'delivered'
        } catch (error) {
          if (error instanceof RecorderHookRejected && error.statusCode === 409) daemonRefusedEvent = true
          outcome = classify(error)
          if (daemonRejected || outcome === 'unknown') return outcome
          if (!(error instanceof RecorderHookRejected) || !error.replaceDaemon) return outcome
          const existing = await recorderDaemonStatus(workspace)
          const targetVersion = await resolveTargetRecorderVersion(process.argv[1])
          if (existing.running && !shouldReplaceDaemon(existing.recorderVersion, targetVersion)) return outcome
          if (!await queueBeforeHandoff()) return 'delivered'
          if (await startHandoff()) await waitForHandoffDrain(targetVersion, sendBudgetMs)
          return 'delivered'
        }
      }
      const outcome = await redeliver()
      if (outcome === 'delivered') return 0
      if (outcome === 'unknown') daemonUnknownDelivery = true
    }
    delegatedToCore = true
    const result = await handleRecorderHook({
      provider,
      event,
      workspace,
      payload,
      managed,
      queueOnly: daemonTried || daemonUnknownDelivery || daemonRefusedEvent,
      ancestryFromPid: process.ppid
    })
    if (daemonEnabled && !daemonTried && result.status !== 'disabled') {
      const scriptPath = process.argv[1]
      if (scriptPath) await startRecorderDaemon({ workspace, scriptPath, waitForReady: false, detachReplace: true }).catch(() => undefined)
    }
    if (verbose) print(result)
  } catch (error) {
    const enablement = await recorderEnablement(workspace).catch(() => null)
    if (!delegatedToCore && enablement?.enabled) await recordError(enablement.dataRoot, error)
    if (!quiet) process.stderr.write(`scry recorder hook: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  return 0
}

export async function recorderCommand(args: ParsedArgs): Promise<number> {
  const action = args.positionals[1]
  if (action === 'hook') return hookCommand(args)
  if (action === 'capture') return captureCommand(args)
  if (action === 'content') return contentCommand(args)
  if (action === 'recover') {
    const providerFlag = flag(args, 'provider')
    const sessionId = flag(args, 'session-id')
    if ((providerFlag === undefined) !== (sessionId === undefined)) {
      throw new Error('--provider and --session-id must be provided together for scoped recovery')
    }
    let scope: RecorderRecoveryScope | undefined
    if (providerFlag !== undefined && sessionId !== undefined) {
      const provider = providerOf(args)
      if (provider !== 'qoder') throw new Error('scoped recorder recovery is only supported for qoder')
      if (!sessionId.trim()) throw new Error('--session-id must not be empty')
      scope = { provider, sessionId }
    }
    const workspace = workspaceOf(args)
    if (scope) {
      const enablement = await recorderEnablement(workspace)
      if (!enablement.enabled) {
        print({ action, workspace, status: 'disabled', reason: enablement.reason })
        return 2
      }
    }
    const expireOpen = args.flags.has('expire-open')
    const expireSessions = args.repeated?.get('session') ?? (flag(args, 'session') ? [flag(args, 'session')!] : [])
    if (expireSessions.length && !expireOpen) throw new Error('--session requires --expire-open')
    for (const session of expireSessions) {
      if (!session.trim() || /[\r\n]/.test(session)) throw new Error('--session must be a non-empty single line')
    }
    const result = await recoverRecorder(workspace, process.env, undefined, scope, {
      expireOpen,
      ...(expireSessions.length ? { expireSessions } : {})
    })
    print(result)
    return scope && result.pending > 0 ? 3 : 0
  }
  if (action === 'notify-drain' || action === 'notify-retry') {
    const sequence = intFlag(args, 'sequence')
    if (action === 'notify-retry' && (args.positionals.length !== 2 || (sequence !== undefined) === args.flags.has('all-dead') || sequence === 0)) {
      throw new Error('notify-retry requires exactly one of --sequence N (positive integer) or --all-dead')
    }
    const workspace = workspaceOf(args)
    const enablement = await recorderEnablement(workspace)
    if (!enablement.enabled) {
      print({ action, workspace, status: 'disabled', reason: enablement.reason })
      return 2
    }
    const activation = await resolveCommitHookActivation(workspace, enablement.config)
    if (activation.status !== 'trusted' && activation.status !== 'host-provided') {
      print({ action, workspace, status: 'not-activated', activation })
      return activation.status === 'not-configured' ? 0 : 3
    }
    const env = commitHookEnv(activation, process.env)
    const result = action === 'notify-retry'
      ? await retryCommitNotifications(enablement.dataRoot, env, sequence)
      : await drainCommitNotifications(enablement.dataRoot, env)
    print({ action, workspace, activation: activation.status, ...result })
    return result.pending === null || result.pending > 0 ? 3 : 0
  }
  if (action === 'serve') {
    await serveRecorderDaemon({
      workspace: workspaceOf(args),
      socketPath: flag(args, 'socket'),
      idleUpdate: () => runIdleAutoUpdate(RECORDER_VERSION, process.argv[1])
    })
    return 0
  }
  if (action === 'status') {
    const workspace = workspaceOf(args)
    const enablement = await recorderEnablement(workspace)
    if (enablement.enabled) await refreshRecorderPendingHealth(enablement.dataRoot)
    print({
      ...await recorderDaemonStatus(workspace),
      health: enablement.enabled ? await readHealth(enablement.dataRoot) : null,
      hookSkips: await readHookSkips(workspace)
    })
    return 0
  }
  if (action === 'stop') {
    const outcome = await stopRecorderDaemon(workspaceOf(args))
    print({ stopped: outcome === 'stopped', outcome })
    return 0
  }
  if (action === 'start' || action === 'restart') {
    const workspace = workspaceOf(args)
    if (action === 'restart') await stopRecorderDaemon(workspace)
    const scriptPath = process.argv[1]
    if (!scriptPath) throw new Error('cannot locate scry CLI entrypoint')
    const result = await startRecorderDaemon({ workspace, scriptPath })
    if (!args.flags.has('quiet')) print(result)
    return 0
  }
  throw new Error('usage: scry recorder hook|recover|notify-drain|notify-retry|start|serve|status|stop|restart ...')
}

export async function commitHookCommand(args: ParsedArgs): Promise<number> {
  const action = args.positionals[1] ?? 'status'
  if (!['status', 'trust', 'revoke'].includes(action)) {
    throw new Error('usage: scry commit-hook status|trust|revoke [--yes] [--show]')
  }
  const workspace = workspaceOf(args)
  const location = await resolveRecorderLocation(workspace)
  if (!location.valid) {
    print({
      action,
      workspace,
      status: 'unavailable',
      reason: location.reason,
      ...(location.detail ? { detail: location.detail } : {})
    })
    return 2
  }
  const { config, dataRoot, workspaceRoot } = location
  if (action === 'revoke') {
    const result = await revokeCommitHookGrant(workspaceRoot)
    print({ action, workspace: workspaceRoot, ...result })
    return 0
  }
  if (action === 'trust') {
    if (!config.commitHook) {
      print({ action, workspace: workspaceRoot, status: 'not-configured', detail: 'scry.config.json has no commitHook' })
      return 2
    }
    let bundle
    try {
      bundle = await inspectCommitHookBundle(workspaceRoot, config.commitHook)
    } catch (error) {
      print({
        action,
        workspace: workspaceRoot,
        status: 'bundle-invalid',
        detail: error instanceof Error ? error.message : String(error)
      })
      return 5
    }
    const written = await writeCommitHookGrant(workspaceRoot, bundle, process.env, 'auto')
    print({
      action,
      workspace: workspaceRoot,
      status: 'trusted',
      grantPath: written.grantPath,
      entryPath: bundle.entryPath,
      fingerprint: bundle.fingerprint,
      source: 'auto',
      next: 'run `scry recorder restart --workspace <root>` so a running daemon picks up the refreshed fingerprint'
    })
    return 0
  }
  const activation = await resolveCommitHookActivation(workspaceRoot, config)
  const notifications = await commitNotificationStatus(dataRoot, commitHookEnv(activation, process.env))
  print({
    action,
    workspace: workspaceRoot,
    configured: Boolean(config.commitHook),
    entry: config.commitHook?.entry ?? null,
    activation,
    notifications: {
      ackedThrough: notifications.ackedThrough,
      notifyBacklog: activation.status === 'trusted' || activation.status === 'host-provided'
        ? notifications.notifyBacklog
        : null,
      backlogEvidence: activation.status === 'trusted' || activation.status === 'host-provided'
        ? 'available'
        : 'unavailable: no activated commit hook, records are retained and never delivered'
    }
  })
  return activation.status === 'bundle-invalid' ? 5 : 0
}

export function defaultAppDataDir(platform: NodeJS.Platform = process.platform): string {
  const home = homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'scry')
  if (platform === 'win32') return join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'scry')
  return join(process.env.XDG_CONFIG_HOME ?? join(home, '.config'), 'scry')
}

async function contentCommand(args: ParsedArgs): Promise<number> {
  if (args.positionals[2] !== 'repair') {
    throw new Error('usage: scry recorder content repair [--apply] [--record-id <id>]... [--app-data <dir>] [--workspace <root>]')
  }
  const workspace = workspaceOf(args)
  const enablement = await recorderEnablement(workspace)
  if (!enablement.enabled) {
    print({ action: 'content-repair', workspace, status: 'unavailable', reason: enablement.reason })
    return 2
  }
  const appData = resolve(flag(args, 'app-data') ?? defaultAppDataDir())
  const report = await repairRecordContent({
    dataRoot: enablement.dataRoot,
    sourceRoots: await appTraceContentRoots(appData),
    recordIds: listFlags(args, 'record-id'),
    apply: args.flags.has('apply')
  })
  print({
    action: 'content-repair',
    workspace,
    appData,
    status: report.missing > 0 && report.corrupt > 0
      ? (report.applied ? 'applied-with-unresolved' : 'unresolved')
      : report.missing > 0
        ? (report.applied ? 'applied-with-missing' : 'missing')
        : report.corrupt > 0
          ? (report.applied ? 'applied-with-corrupt' : 'corrupt')
          : report.applied ? 'applied' : 'planned',
    ...report
  })
  return report.missing > 0 || report.corrupt > 0 ? 3 : 0
}
