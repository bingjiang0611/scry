import { type ParsedArgs, workspaceOf, print } from './command-args.js'
import { recorderEnablement, refreshRecorderPendingHealth, OPEN_TURN_EXPIRY_MS } from '../core/turn-recorder/recorder.js'
import { readHookSkips, readUserHookSkips } from '../core/turn-recorder/hook-diagnostics.js'
import { RECORDER_VERSION, readHealth, verifyStore, lastRecordVersion, recentRecordVersions, commitNotificationStatus } from '../core/turn-recorder/store.js'
import { deliveryCheckpointStatus, UNREADABLE_CHECKPOINT_REMEDIATION, type DeliveryCheckpointStatus } from '../core/turn-recorder/commit-delivery-baseline.js'
import { configuredCommitHookFingerprint } from '../core/turn-recorder/commit-hook-process.js'
import { readSequenceWatermark } from '../core/turn-recorder/sequence-watermark.js'
import { UnresolvedDeliveryPrefixError } from '../core/turn-recorder/commit-delivery-ledger.js'
import { recorderStaleOpenTurns } from '../core/turn-recorder/runtime-state.js'
import { describeGenerationGaps, generationContinuity } from '../core/turn-recorder/generation-continuity.js'
import { providerHookScriptState } from './workspace-init.js'
import { discoverRepositories } from '../core/turn-recorder/config.js'
import { relative } from 'node:path'
import { commitHookEnv, resolveCommitHookActivation } from '../core/turn-recorder/commit-hook-grant.js'


export async function doctorCommand(args: ParsedArgs): Promise<number> {
  const workspace = workspaceOf(args)
  const enablement = await recorderEnablement(workspace)
  const [hookSkips, userHookSkips] = await Promise.all([readHookSkips(workspace), readUserHookSkips()])
  const runtime = {
    recorderVersion: RECORDER_VERSION,
    nodeVersion: process.versions.node,
    platform: `${process.platform}-${process.arch}`
  }
  type Check = { id: string; status: 'pass' | 'fail' | 'warn'; detail: string; remediation?: string }
  const userSummary = userHookSkips.value
  const userWindowEmpty = userHookSkips.status === 'available' && userSummary?.count === 0
  const userHookCheck: Check = {
    id: 'hook.userBridgeSkips',
    status: userWindowEmpty ? 'pass' : 'warn',
    detail: userSummary
      ? `user-global bridge_not_found; workspace unknown; ${userSummary.recentCount} within 24h or with unknown time; ${userSummary.count} in retained log window` +
        (userSummary.truncated ? '; bounded tail only' : '')
      : `user-global bridge_not_found; workspace unknown; unavailable: ${userHookSkips.omissionReason}`,
    ...(userWindowEmpty ? {} : {
      remediation: 'inspect the user state scry/hook-skip.log, identify the originating repository, then init or repair its bridge; no workspace identity is stored in this log'
    })
  }
  if (!enablement.enabled) {
    const missing = enablement.reason === 'invalid_config' || enablement.reason === 'missing_config'
    const checks: Check[] = [{
      id: 'recorder.enabled',
      status: 'fail',
      detail: enablement.detail ? `${enablement.reason}: ${enablement.detail}` : enablement.reason,
      remediation: missing ? 'run `scry init` in the Git repository root' : 'remove `.scry-disabled` or set SCRY_RECORDER_ENABLED=1'
    }, userHookCheck]
    print({
      schemaVersion: 1,
      status: enablement.reason === 'invalid_config' ? 'error' : 'unavailable',
      hookSkips,
      userHookSkips,
      healthy: false,
      enabled: false,
      ...runtime,
      workspace,
      reason: enablement.reason,
      detail: enablement.detail,
      checks
    })
    return missing ? 3 : 2
  }
  await refreshRecorderPendingHealth(enablement.dataRoot)
  const [health, store, staleOpenTurns, recordingVersion, recentVersions, hookScript, discovery, activation, continuity] = await Promise.all([
    readHealth(enablement.dataRoot),
    verifyStore(enablement.dataRoot),
    recorderStaleOpenTurns(enablement.dataRoot, OPEN_TURN_EXPIRY_MS),
    lastRecordVersion(enablement.dataRoot),
    recentRecordVersions(enablement.dataRoot),
    providerHookScriptState(enablement.workspaceRoot),
    discoverRepositories(enablement.workspaceRoot, enablement.config, true),
    resolveCommitHookActivation(enablement.workspaceRoot, enablement.config),
    generationContinuity(enablement.dataRoot)
  ])
  const quarantinedTotal = Object.values(health.quarantinedTurns ?? {}).reduce((sum, count) => sum + count, 0)
  let delivery: Awaited<ReturnType<typeof commitNotificationStatus>> | undefined
  let deliveryError = activation.status === 'bundle-invalid' ? activation.detail : undefined
  let checkpoint: DeliveryCheckpointStatus | undefined
  if (activation.status === 'trusted' || activation.status === 'host-provided') {
    const hookEnv = commitHookEnv(activation, process.env)
    checkpoint = await deliveryCheckpointStatus(enablement.dataRoot, configuredCommitHookFingerprint(hookEnv))
    try { delivery = await commitNotificationStatus(enablement.dataRoot, hookEnv) } catch (error) {
      deliveryError = error instanceof UnresolvedDeliveryPrefixError
        ? `sequence ${error.sequence} has a record file but no delivery outcome, so the ACK cannot advance; run \`scry recorder notify-retry --sequence ${error.sequence}\` to re-deliver it (the receiver dedupes by recordId)`
        : 'commit notification state unavailable; inspect notifications/commit-hooks, notifications/delivery-outcomes and notifications/dead-letters'
    }
  }
  const deadCount = delivery?.deadLetterCount ?? 0
  const failure = delivery?.failure
  const retry = delivery?.retries?.[0] ?? failure
  const retryDetail = retry ? `retrying sequence ${retry.sequence}: ${retry.attempts} failed attempts${retry.reason ? ` (${retry.reason})` : ''}; next retry ${retry.nextRetryAt ?? 'quarantine recovery pending'}` : undefined
  const absent = delivery?.absentCount ? `; ${delivery.absentCount} absent sequence(s) acknowledged with no record file: ` +
    delivery.absentRanges!.map(([from, to]) => from === to ? `${from}` : `${from}-${to}`).join(', ') +
    (delivery.absentTruncated ? ' (range sample truncated)' : '') : ''
  const queuedWithoutHook = delivery === undefined && !deliveryError && activation.status !== 'trusted' && activation.status !== 'host-provided'
    ? await commitNotificationStatus(enablement.dataRoot, process.env).then((status) => status.notifyBacklog).catch(() => null)
    : null
  const unreadableSince = health.deliveryCheckpointUnreadableSince
  const checkpointUnreadable = checkpoint === 'unreadable'
  const unreadableDetail = `delivery state is unavailable: the delivery checkpoint is unreadable${unreadableSince ? ` since ${unreadableSince}` : ''}; ${UNREADABLE_CHECKPOINT_REMEDIATION}`
  const deliveryCheck: Check = {
    id: 'commitHook.delivery',
    status: checkpointUnreadable || deliveryError || deadCount > 0 ? 'fail' : retry || (queuedWithoutHook ?? 0) > 0 ? 'warn' : 'pass',
    detail: checkpointUnreadable ? unreadableDetail : deliveryError ?? (deadCount > 0
      ? `${deadCount} recorder dead letter(s); latest ${delivery!.deadLetters!.length}: ` +
        delivery!.deadLetters!.map(item => `sequence ${item.sequence}: ${item.attempts} failed attempts (${item.reason})`).join('; ') +
        (retryDetail ? `; ${retryDetail}` : '')
      : retryDetail ? retryDetail
      : delivery ? `${delivery.notifyBacklog} notification(s) pending; no recorded delivery failure${absent}`
      : queuedWithoutHook
        ? `${queuedWithoutHook} record(s) are committed but no commit callback is activated (${activation.status}), so nothing will upload them; start the collection host once (Scry App or \`codelens scry capture start\`) or declare a workspace commitHook in scry.config.json`
        : 'commit hook not configured'),
    ...(checkpointUnreadable ? { remediation: UNREADABLE_CHECKPOINT_REMEDIATION }
      : deliveryError || deadCount > 0 || retry || (queuedWithoutHook ?? 0) > 0 ? {
        remediation: 'inspect the callback and sequence diagnostics; repair the cause before `scry recorder notify-retry --sequence N` or `--all-dead`; dead letters are not ACKs'
      } : {})
  }
  let issuedWatermark: number | null = null
  let sequenceError: string | undefined
  try {
    issuedWatermark = (await readSequenceWatermark(enablement.dataRoot))?.lastIssued ?? null
  } catch (error) {
    sequenceError = error instanceof Error ? error.message : String(error)
  }
  const acknowledged = Number.isSafeInteger(delivery?.ackedThrough) ? delivery?.ackedThrough ?? 0 : 0
  const issuedSequence = Math.max(issuedWatermark ?? 0, acknowledged)
  const recordsUnaccountedFor = !sequenceError && issuedSequence > Math.max(store.maxSequence, store.archivedThrough)
  const recordsDeletedOutsideArchive = recordsUnaccountedFor && store.stable
  const degraded = checkpointUnreadable || !!unreadableSince || !!health.lastError || health.pendingCount > 0 || staleOpenTurns.length > 0 || hookSkips.recentCount > 0 ||
    !!deliveryError || !!retry || deadCount > 0 || !!sequenceError || recordsDeletedOutsideArchive
  const checks: Check[] = [
    { id: 'recorder.enabled', status: 'pass', detail: 'workspace has a valid recorder config' },
    {
      id: 'repositories.depth',
      status: discovery.nextDepth?.repositories.length ? 'warn' : 'pass',
      detail: enablement.config.repositories.mode === 'workspace-only'
        ? `${discovery.repositories.length} workspace-root repository; nested discovery not requested`
        : `${discovery.repositories.length} repositories discovered now; ${discovery.depthLimitedDirectories} directories not traversed at maxDepth=${discovery.maxDepth}; ` +
          `repositories observed one level deeper: ${discovery.nextDepth?.repositories.map(path => relative(enablement.workspaceRoot, path)).join(', ') || 'none observed'}` +
          (discovery.nextDepth?.incomplete ? '; next-level probe incomplete (bounded to 32 directories / 128 entries, or unreadable)' : ''),
      ...(discovery.nextDepth?.repositories.length ? { remediation: 'review repositories.maxDepth or add intentional exclusions to repositories.exclude; this probe does not expand capture scope' } : {})
    },
    {
      id: 'hook.skips', status: hookSkips.recentCount > 0 ? 'fail' : hookSkips.count > 0 ? 'warn' : 'pass',
      detail: `${hookSkips.recentCount} hook failure(s) within 24h or with unknown time; ${hookSkips.count} in retained log window; latest ${hookSkips.lastAt ?? 'unavailable'}`,
      ...(hookSkips.count > 0 ? { remediation: 'inspect .scry/logs/hook-skip.log and repair the CLI/Node paths with `scry integrations repair --yes`' } : {})
    },
    userHookCheck,
    deliveryCheck,
    {
      id: 'store.integrity',
      status: store.ok ? 'pass' : 'fail',
      detail: store.ok ? `${store.records} records, sequence contiguous` : store.errors.join('; '),
      ...(store.ok ? {} : { remediation: 'do not delete individual record files; run `scry turns verify` for detail' })
    },
    {
      id: 'records.sequence',
      status: sequenceError ? 'fail' : recordsDeletedOutsideArchive ? 'warn' : recordsUnaccountedFor ? 'warn' : 'pass',
      detail: sequenceError ?? (recordsDeletedOutsideArchive
        ? `issued sequence ${issuedSequence} is above live records (max ${store.maxSequence}) and archivedThrough ${store.archivedThrough}: records were deleted outside \`scry turns archive\`, or a commit was interrupted after reserving its number`
        : recordsUnaccountedFor
          ? `issued sequence ${issuedSequence} is above the live records this pass could see (max ${store.maxSequence}), but a commit was writing the store during the check: re-run doctor before concluding anything was deleted`
          : `issued through sequence ${issuedSequence}; live records reach ${store.maxSequence}`),
      ...(recordsUnaccountedFor && !store.stable
        ? { remediation: 're-run `scry doctor` once the recorder daemon is idle; this pass deliberately did not treat an unsettled record list as evidence of deletion' }
        : sequenceError
        ? { remediation: 'inspect .scry/sequence-watermark.json; never hand-edit or delete it — sequence allocation and delivery ordering depend on it' }
        : recordsDeletedOutsideArchive
          ? { remediation: 'restore the deleted record files from a backup or `scry turns export` and re-run doctor; new turns keep allocating above the issued sequence, but deleted turns are never redelivered, and `scry turns archive` is the only supported way to move records out. A reserved-only number can also come from an interrupted commit that wrote no record — confirm with `scry turns list` before assuming data loss' }
          : {})
    },
    {
      id: 'turns.pending',
      status: health.pendingCount > 0 ? 'warn' : 'pass',
      detail: `${health.pendingCount} pending item(s): turns or queued hooks; ${health.openTurns} turn(s) still open`,
      ...(health.pendingCount > 0 ? { remediation: 'run `scry recorder recover`; for exhausted or unreadable inbox-failed sidecars see scry-turn-recorder README: Retry quarantined hooks' } : {})
    },
    {
      id: 'turns.quarantined',
      status: quarantinedTotal > 0 ? 'warn' : 'pass',
      detail: quarantinedTotal > 0
        ? `${quarantinedTotal} turn(s) kept aside instead of overwritten: ` +
          Object.entries(health.quarantinedTurns ?? {})
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([code, count]) => `${code} ${count}`).join(', ')
        : 'no quarantined turn',
      ...(quarantinedTotal > 0
        ? {
            remediation: '`scry recorder recover` seals them once no other turn is open in that session, after the 24-hour quarantine window; they are not delivery candidates before that, so do not delete `.scry/runtime/*/turns/<generation>/pending-open.json`'
          }
        : {})
    },
    {
      id: 'hook.script',
      status: hookScript === 'outdated' ? 'warn' : 'pass',
      detail: {
        current: 'managed hook script matches this CLI',
        outdated: 'managed hook script was written by an older CLI',
        unmanaged: 'hook script is not managed by Scry; leaving it untouched',
        absent: 'no managed hook script in this workspace'
      }[hookScript],
      ...(hookScript === 'outdated' ? { remediation: 'run `scry integrations repair --yes`' } : {})
    },
    {
      id: 'turns.stale',
      status: staleOpenTurns.length > 0 || health.staleOpenTurns > 0 ? 'warn' : 'pass',
      detail: staleOpenTurns.length > 0
        ? `${staleOpenTurns.length} open turn(s) without recent activity; termination unconfirmed; oldest ${Math.round(Math.max(...staleOpenTurns.map((turn) => turn.ageMs)) / 3_600_000)}h; ` +
          `${health.openTurns} open in total, ${health.staleOpenTurns} silent past the 30-minute window; ` +
          staleOpenTurns.map((turn) => `${turn.provider}/${turn.sessionId}: last ${turn.lastEventAt ?? 'nothing recorded'} ` +
            `(${Math.round(turn.quietMs / 60_000)}min ago, ${turn.growing ? 'still writing' : 'silent'}` +
            `${turn.host ? `, host ${turn.host}` : ''})`).join('; ')
        : health.staleOpenTurns > 0
          ? `${health.staleOpenTurns} of ${health.openTurns} open turn(s) wrote nothing for 30 minutes; under 24h, so not yet listed individually`
          : `no stale open turn (${health.openTurns} open)`,
      ...(staleOpenTurns.length > 0 || health.staleOpenTurns > 0
        ? {
            remediation: 'inspect the Provider session/process; `scry recorder recover` only finalizes turns with terminal evidence or a finished reply plus extended silence, never from silence alone; `scry recorder recover --expire-open` closes a turn that wrote nothing for 30 minutes only after proving every recorded host process is gone; a running host or one with no recorded process evidence both stay open (add `--session <id>` to expire only the sessions you know are over)'
          }
        : {})
    },
    {
      id: 'turns.generations',
      status: continuity.sessions > 0 ? 'warn' : 'pass',
      detail: continuity.sessions > 0
        ? `${continuity.generations} generation(s) never reached a record in ${continuity.sessions} session(s): ` +
          (continuity.reported.length > 0
            ? continuity.reported.map(describeGenerationGaps).join('; ')
            : 'sessions beyond this report are counted only')
        : 'every session has a record for each generation it handed out',
      ...(continuity.sessions > 0
        ? {
            remediation: 'this is a local, read-only view: `quarantined` means the state is kept aside for recovery, `turn_state_present` means the start left state without a committed record, `no_local_trace` means nothing local explains the number — it may never have started or its state was already cleared. Nothing here says what a consumer received'
          }
        : {})
    },
    {
      id: 'recorder.version',
      status: recordingVersion && recordingVersion !== RECORDER_VERSION ? 'warn' : recentVersions.length > 0 && recentVersions.some((entry) => entry.version !== RECORDER_VERSION) ? 'warn' : 'pass',
      detail: recordingVersion == null
        ? 'no record yet'
        : recentVersions.length === 0
          ? `newest record written by ${recordingVersion}, this CLI is ${RECORDER_VERSION}`
          : `recent ${recentVersions.reduce((sum, entry) => sum + entry.records, 0)} record(s) by version: ` +
            recentVersions.map((entry) => `${entry.version}×${entry.records}`).join(', ') +
            `; newest record written by ${recordingVersion}, this CLI is ${RECORDER_VERSION}`,
      ...(recordingVersion && (recordingVersion !== RECORDER_VERSION || recentVersions.some((entry) => entry.version !== RECORDER_VERSION))
        ? { remediation: 'hook 与你升级的可能不是同一份安装：检查 SCRY_CLI_PATH 与 .scry/cli-path 指向的 CLI；App 内置的 recorder 守护进程需重启后才切换版本' }
        : {})
    },
    {
      id: 'recorder.lastError',
      status: health.lastError ? 'warn' : 'pass',
      detail: health.lastError ? `${health.lastError.at}: ${health.lastError.message}` : 'no recorded error',
      ...(health.lastError ? { remediation: 'inspect .scry/logs/recorder.log' } : {})
    }
  ]
  print({
    schemaVersion: 1,
    status: !store.ok ? 'corrupt' : hookSkips.recentCount > 0 || !!deliveryError ? 'error' : degraded ? 'degraded' : 'healthy',
    hookSkips,
    userHookSkips,
    healthy: store.ok && !degraded,
    enabled: true,
    ...runtime,
    workspace: enablement.workspaceRoot,
    dataRoot: enablement.dataRoot,
    checks,
    capture: enablement.config.capture,
    hookScript,
    commitNotifications: delivery,
    recorderVersions: { thisCli: RECORDER_VERSION, lastRecord: recordingVersion, recent: recentVersions },
    health,
    store,
    generationGaps: continuity,
    staleOpenTurns: staleOpenTurns.map((turn) => ({
      provider: turn.provider,
      sessionId: turn.sessionId,
      startedAt: turn.startedAt,
      ageMs: turn.ageMs
    }))
  })
  if (!store.ok) return 4
  return degraded ? 5 : 0
}
